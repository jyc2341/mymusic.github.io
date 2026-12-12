/*!
 * Player —— 音乐播放核心（精简版）
 *
 * 设计原则：简单、可预测。不做「自动修复」类花活，
 * 只保留必要的容错，避免各机制互相干扰。
 *
 * 后端：
 *   - native : webcat.mediaSession（后台播放 / 锁屏 / 通知栏 / 耳机键）
 *   - html5  : <audio>（原生不可用时兜底）
 *
 * 进度来源：
 *   - native : watchPosition（原生主动推），失败则轮询 getState
 *   - html5  : timeupdate
 *   两者都不看 backend 标记，谁有数据就更新谁。
 */
(function (global) {
	'use strict';

	var MODES = ['list', 'one', 'shuffle'];

	function fmtTime(ms) {
		if (!isFinite(ms) || ms < 0) ms = 0;
		var s = Math.floor(ms / 1000);
		var m = Math.floor(s / 60);
		s = s % 60;
		return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
	}

	function uid() {
		return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
	}

	/* ---------- 桥就绪 ---------- */
	function whenWebcatReady(cb, onFail) {
		if (global.webcat) return cb(global.webcat);
		var n = 0;
		var timer = setInterval(function () {
			if (global.webcat) {
				clearInterval(timer);
				cb(global.webcat);
			} else if (++n > 60) {
				clearInterval(timer);
				if (onFail) onFail();
			}
		}, 50);
	}

	/* ---------- 存储 ---------- */
	var STORE_KEY = 'player_state.json';

	function readStore() {
		try {
			var raw = global.localStorage.getItem(STORE_KEY);
			return raw ? JSON.parse(raw) : null;
		} catch (e) {
			return null;
		}
	}

	function writeStore(data) {
		try {
			global.localStorage.setItem(STORE_KEY, JSON.stringify(data));
		} catch (e) {}
	}

	/* ================= 播放器 ================= */
	function Player() {
		this.tracks = [];
		this.index = -1;
		this.playing = false;
		this.mode = 'list';
		this.volume = 1;
		this.position = 0;
		this.duration = 0;

		this.backend = 'none';    // 'native' | 'html5' | 'none'
		this.webcat = null;
		this._audio = null;

		this._listeners = {};
		this._restored = false;

		// 进度订阅
		this._wpFrames = 0;
		this._pollTimer = null;
		this._polling = false;

		// HTML5 播放启动超时
		this._startTimer = null;
	}

	/* ---------- 事件 ---------- */
	Player.prototype.on = function (evt, fn) {
		(this._listeners[evt] || (this._listeners[evt] = [])).push(fn);
		return this;
	};

	Player.prototype.emit = function (evt, data) {
		var arr = this._listeners[evt] || [];
		for (var i = 0; i < arr.length; i++) {
			try { arr[i](data); } catch (e) { console.warn(e); }
		}
	};

	/* ---------- 初始化 ---------- */
	Player.prototype.init = function () {
		var self = this;

		this._initHtml5();

		whenWebcatReady(function (wc) {
			self.webcat = wc;
			self._initNative();
		}, function () {
			// 没拿到桥：仅用 HTML5
			self.backend = 'html5';
			self._restore();
			self.emit('ready', { backend: 'html5' });
		});
	};

	Player.prototype._initNative = function () {
		var self = this;
		var wc = this.webcat;

		var supported = false;
		try {
			supported = !!(wc.mediaSession && wc.mediaSession.isSupported &&
				wc.mediaSession.isSupported().supported);
		} catch (e) {
			supported = false;
		}

		if (!supported) {
			this.backend = 'html5';
			this._restore();
			this.emit('ready', { backend: 'html5' });
			return;
		}

		this.backend = 'native';

		/* --- 状态事件 --- */
		try {
			wc.on('mediaSession.state', function (s) {
				if (!s) return;
				if (typeof s.playing === 'boolean') self.playing = s.playing;
				if (typeof s.position === 'number') self.position = s.position;
				if (typeof s.duration === 'number' && s.duration > 0) self.duration = s.duration;
				if (typeof s.index === 'number' && s.index >= 0 && s.index !== self.index) {
					self.index = s.index;
					self.emit('track', self.currentTrack());
				}
				self.emit('state', self.getState());
			});

			wc.on('mediaSession.trackChanged', function (e) {
				if (!e || typeof e.index !== 'number') return;
				self.index = e.index;
				self.position = 0;
				self.duration = (e.item && e.item.duration) || 0;
				self.emit('track', self.currentTrack());
				self.emit('state', self.getState());
				self._save();
			});

			wc.on('mediaSession.ended', function () {
				self.emit('state', self.getState());
			});
		} catch (e) {
			console.warn('mediaSession 事件订阅失败', e);
		}

		/* --- 进度订阅 --- */
		this._subscribeProgress();

		/* --- 清掉可能残留的原生状态，再建会话 --- */
		Promise.resolve()
			.then(function () {
				try { wc.mediaSession.stop(); } catch (e) {}
				try { wc.mediaSession.clear(); } catch (e) {}
			})
			.then(function () {
				return wc.mediaSession.create({ background: true });
			})
			.then(function () {
				try { wc.mediaSession.setVolume(self.volume); } catch (e) {}
			})
			.catch(function (err) {
				console.warn('mediaSession.create 失败', err);
				self.emit('notice', '后台播放不可用：打包时请勾选「前台服务」');
			})
			.then(function () {
				self._restore();
				self.emit('ready', { backend: self.backend });
			});
	};

	/* 订阅原生进度：watchPosition 为主，3 秒无数据则轮询 */
	Player.prototype._subscribeProgress = function () {
		var self = this;
		var wc = this.webcat;
		if (!wc || !wc.mediaSession) return;

		if (wc.mediaSession.watchPosition) {
			Promise.resolve()
				.then(function () {
					return wc.mediaSession.watchPosition(400, function (p) {
						if (!p) return;

						// 不看 backend：watchPosition 有数据就说明原生在播
						self._wpFrames++;
						self._applyNativeProgress(p);
					});
				})
				.catch(function (err) {
					console.warn('watchPosition 失败，改用轮询', err);
					self._startPoll();
				});

			// watchPosition 可能返回成功但从不推数据 —— 3 秒后检查
			setTimeout(function () {
				if (!self._wpFrames) {
					console.warn('watchPosition 无数据，启动轮询');
					self._startPoll();
				}
			}, 3000);
		} else {
			this._startPoll();
		}
	};

	/* 把原生进度帧应用到状态并广播 */
	Player.prototype._applyNativeProgress = function (p) {
		if (typeof p.position === 'number') this.position = p.position;
		if (typeof p.duration === 'number' && p.duration > 0) this.duration = p.duration;
		if (typeof p.playing === 'boolean') this.playing = p.playing;
		if (typeof p.index === 'number' && p.index >= 0 && p.index !== this.index) {
			this.index = p.index;
			this.emit('track', this.currentTrack());
		}
		this.emit('progress', { position: this.position, duration: this.duration });
	};

	/* 轮询兜底 */
	Player.prototype._startPoll = function () {
		var self = this;
		if (this._polling) return;
		this._polling = true;

		this._pollTimer = setInterval(function () {
			if (!self.webcat || !self.webcat.mediaSession) return;
			try {
				var s = self.webcat.mediaSession.getState();
				if (!s || !s.ok) return;
				self._applyNativeProgress(s);
			} catch (e) {}
		}, 500);
	};

	Player.prototype._stopPoll = function () {
		if (this._pollTimer) clearInterval(this._pollTimer);
		this._pollTimer = null;
		this._polling = false;
	};

	/* ---------- HTML5 后端 ---------- */
	Player.prototype._initHtml5 = function () {
		var self = this;
		var audio = new Audio();
		audio.preload = 'metadata';
		this._audio = audio;

		audio.addEventListener('timeupdate', function () {
			if (!audio.duration) return;
			self.position = audio.currentTime * 1000;
			if (isFinite(audio.duration)) self.duration = audio.duration * 1000;
			self.emit('progress', { position: self.position, duration: self.duration });
		});

		audio.addEventListener('loadedmetadata', function () {
			if (isFinite(audio.duration) && audio.duration > 0) {
				self.duration = audio.duration * 1000;
			}
			self.emit('state', self.getState());
			self.emit('progress', { position: self.position, duration: self.duration });
		});

		audio.addEventListener('play', function () {
			self.playing = true;
			clearTimeout(self._startTimer);
			self.emit('state', self.getState());
		});

		audio.addEventListener('pause', function () {
			self.playing = false;
			self.emit('state', self.getState());
		});

		audio.addEventListener('ended', function () {
			if (self.mode === 'one') {
				audio.currentTime = 0;
				audio.play().catch(function () {});
			} else {
				self.next();
			}
		});

		audio.addEventListener('error', function () {
			if (self.playing) {
				self.playing = false;
				self.emit('state', self.getState());
				self.emit('notice', '这首歌播放失败了');
			}
		});
	};

	/* ================= 曲库 ================= */
	Player.prototype.addTracks = function (list, opts) {
		opts = opts || {};
		var self = this;
		var added = 0;

		(list || []).forEach(function (t) {
			if (!t || !(t.url || t.path)) return;

			// 去重
			var dup = self.tracks.some(function (x) {
				return (t.url && x.url === t.url) || (t.path && x.path === t.path);
			});
			if (dup) return;

			self.tracks.push({
				id: uid(),
				songId: t.songId || '',
				rid: t.rid || '',
				origin: t.origin || '',
				cover: t.cover || '',
				album: t.album || '',
				duration: t.duration || 0,
				title: t.title || '未知歌曲',
				artist: t.artist || (t.url ? '在线音乐' : '本地音乐'),
				url: t.url || '',
				source: t.source || '',
				path: t.path || '',
				webOnly: /^(data|blob):/i.test(t.url || '')
			});
			added++;
		});

		if (!added) {
			if (list && list.length) this.emit('notice', '已经在列表里了');
			return added;
		}

		// 如果原来的歌不合适原生播放，整体改用 HTML5
		if (this._hasWebOnly() && this.backend === 'native') {
			this.backend = 'html5';
		}

		this._save();
		this.emit('list', this.tracks);

		if (this.index < 0 && this.tracks.length) {
			this.index = 0;
			this.emit('track', this.currentTrack());
		}

		if (opts.play) this.play(this.index, true);
		return added;
	};

	Player.prototype.removeTrack = function (id) {
		var i = this.tracks.findIndex(function (t) { return t.id === id; });
		if (i < 0) return;

		var wasCurrent = i === this.index;
		this.tracks.splice(i, 1);

		if (!this.tracks.length) {
			this.clear();
			return;
		}

		if (i < this.index) {
			this.index--;
		} else if (wasCurrent) {
			if (this.index >= this.tracks.length) this.index = 0;
			this.emit('track', this.currentTrack());
			this.play(this.index, true);
		}

		this._save();
		this.emit('list', this.tracks);
	};

	Player.prototype.clear = function () {
		this.tracks = [];
		this.index = -1;
		this.playing = false;
		this.position = 0;
		this.duration = 0;

		if (this.backend === 'native' && this.webcat) {
			try { this.webcat.mediaSession.stop(); } catch (e) {}
			try { this.webcat.mediaSession.clear(); } catch (e) {}
		} else if (this._audio) {
			this._audio.pause();
			this._audio.removeAttribute('src');
		}

		this._save();
		this.emit('list', this.tracks);
		this.emit('track', null);
		this.emit('state', this.getState());
	};

	Player.prototype._hasWebOnly = function () {
		// 全部都是 data:/blob: 时才必须用 HTML5
		if (!this.tracks.length) return false;
		return this.tracks.every(function (t) { return t.webOnly; });
	};

	/* ================= 播放控制 ================= */
	Player.prototype.currentTrack = function () {
		return this.tracks[this.index] || null;
	};

	Player.prototype.play = function (atIndex, force) {
		var self = this;

		if (!this.tracks.length) {
			this.emit('notice', '先添加几首歌吧');
			return;
		}

		if (typeof atIndex === 'number' && atIndex >= 0 && atIndex < this.tracks.length) {
			if (atIndex === this.index && this.playing && !force) return;
			this.index = atIndex;
		}
		if (this.index < 0) this.index = 0;

		var t = this.currentTrack();
		this.emit('track', t);

		if (this.backend === 'native') {
			// 原生：每次起播都重建队列 + autoPlay，最可靠
			this._playNative();
		} else {
			this._playHtml5();
		}
	};

	Player.prototype._playNative = function () {
		var self = this;
		var wc = this.webcat;
		var t = this.currentTrack();

		if (!wc || !wc.mediaSession || !t || t.webOnly) {
			// 原生播不了这份资源 -> 用 HTML5
			this._playHtml5();
			return;
		}

		var items = this.tracks.map(function (x) {
			var item = {
				title: x.title || '未知歌曲',
				artist: x.artist || '',
				album: x.album || '',
				art: self._safeArt(x.cover),
				duration: x.duration || 0
			};
			if (x.url) item.url = x.url;
			else {
				item.source = x.source || 'fs';
				item.path = x.path;
			}
			return item;
		});

		Promise.resolve()
			.then(function () {
				return wc.mediaSession.setQueue({
					items: items,
					startIndex: self.index,
					autoPlay: true
				});
			})
			.then(function () {
				try { wc.mediaSession.setRepeat(self.mode === 'one' ? 'one' : 'all'); } catch (e) {}
				try { wc.mediaSession.setShuffle(self.mode === 'shuffle'); } catch (e) {}
				try { wc.mediaSession.setVolume(self.volume); } catch (e) {}

				self.playing = true;
				self.emit('state', self.getState());
				self._save();
			})
			.catch(function (err) {
				console.warn('原生播放失败，改用 HTML5', err);
				self.backend = 'html5';
				self._playHtml5();
			});
	};

	Player.prototype._playHtml5 = function () {
		var self = this;
		var t = this.currentTrack();
		if (!t) return;

		var url = t.url || t.path || '';
		var audio = this._audio;

		if (audio.getAttribute('src') !== url) {
			audio.src = url;
		}
		audio.volume = this.volume;

		var p = audio.play();
		if (p && p.catch) {
			p.catch(function (err) {
				console.warn('HTML5 播放失败', err);
				self.playing = false;
				self.emit('state', self.getState());
				self.emit('notice', '无法播放：' + t.title);
			});
		}

		// 8 秒还没进入播放态，提示失败（不再自动重试，避免循环）
		clearTimeout(this._startTimer);
		this._startTimer = setTimeout(function () {
			if (self.backend === 'html5' && !self.playing) {
				self.emit('notice', '这首歌加载超时：' + (t.title || ''));
			}
		}, 8000);
	};

	Player.prototype.playPause = function () {
		if (this.playing) this.pause();
		else this.play(this.index, true);
	};

	Player.prototype.pause = function () {
		if (this.backend === 'native' && this.webcat && this.webcat.mediaSession) {
			try { this.webcat.mediaSession.pause(); } catch (e) {}
			this.playing = false;
			this.emit('state', this.getState());
			this._save();
		} else if (this._audio) {
			this._audio.pause();
			this._save();
		}
	};

	Player.prototype.next = function () {
		var n = this.tracks.length;
		if (!n) return;

		var i;
		if (this.mode === 'shuffle' && n > 1) {
			var guard = 0;
			do {
				i = Math.floor(Math.random() * n);
				guard++;
			} while (i === this.index && guard < 40);
		} else {
			i = (this.index + 1) % n;
		}

		this.play(i, true);
	};

	Player.prototype.prev = function () {
		var n = this.tracks.length;
		if (!n) return;

		// 播过 3 秒：回到本曲开头
		if (this.position > 3000) {
			this.seekTo(0);
			return;
		}

		var i = (this.index - 1 + n) % n;
		this.play(i, true);
	};

	Player.prototype.seekTo = function (ms) {
		ms = Math.max(0, ms || 0);
		this.position = ms;

		if (this.backend === 'native' && this.webcat && this.webcat.mediaSession) {
			try { this.webcat.mediaSession.seekTo(ms); } catch (e) {}
		} else if (this._audio) {
			this._audio.currentTime = ms / 1000;
		}

		this.emit('progress', { position: ms, duration: this.duration });
	};

	Player.prototype.setVolume = function (v) {
		this.volume = Math.min(1, Math.max(0, v));

		if (this.backend === 'native' && this.webcat && this.webcat.mediaSession) {
			try { this.webcat.mediaSession.setVolume(this.volume); } catch (e) {}
		} else if (this._audio) {
			this._audio.volume = this.volume;
		}
		this._save();
	};

	Player.prototype.setMode = function (mode) {
		if (MODES.indexOf(mode) < 0) return;
		this.mode = mode;

		if (this.backend === 'native' && this.webcat && this.webcat.mediaSession) {
			try { this.webcat.mediaSession.setRepeat(mode === 'one' ? 'one' : 'all'); } catch (e) {}
			try { this.webcat.mediaSession.setShuffle(mode === 'shuffle'); } catch (e) {}
		}
		this._save();
		this.emit('mode', this.mode);
	};

	Player.prototype.getState = function () {
		return {
			playing: this.playing,
			position: this.position,
			duration: this.duration,
			index: this.index,
			mode: this.mode,
			volume: this.volume,
			backend: this.backend,
			track: this.currentTrack()
		};
	};

	/* 封面地址必须像图片，否则原生媒体会话可能整条通知都不显示 */
	Player.prototype._safeArt = function (cover) {
		if (!cover) return '';
		var s = String(cover).trim();
		if (!/^https?:\/\//i.test(s)) return '';
		if (/\.(mp3|m4a|mp4|json|html?)(\?|$)/i.test(s)) return '';
		return s;
	};

	/* ================= 持久化 ================= */
	Player.prototype._save = function () {
		var data = {
			tracks: this.tracks,
			index: this.index,
			mode: this.mode,
			volume: this.volume,
			position: this.position
		};
		writeStore(data);

		var wc = this.webcat;
		if (wc && wc.fs) {
			try {
				wc.fs.writeFile(STORE_KEY, JSON.stringify(data)).catch(function () {});
			} catch (e) {}
		}
	};

	Player.prototype._restore = function () {
		var self = this;
		if (this._restored) return;
		this._restored = true;

		var wc = this.webcat;

		var apply = function (data) {
			if (!data || !Array.isArray(data.tracks)) return;

			self.tracks = data.tracks.filter(function (t) {
				return t && (t.url || t.path);
			}).map(function (t) {
				if (!t.id) t.id = uid();
				if (typeof t.songId !== 'string') t.songId = '';
				if (typeof t.webOnly !== 'boolean') t.webOnly = /^(data|blob):/i.test(t.url || '');
				return t;
			});

			var idx = typeof data.index === 'number' ? data.index : -1;
			if (idx < 0 || idx >= self.tracks.length) idx = self.tracks.length ? 0 : -1;
			self.index = idx;

			self.mode = MODES.indexOf(data.mode) >= 0 ? data.mode : 'list';
			self.volume = typeof data.volume === 'number' ? data.volume : 1;

			var pos = typeof data.position === 'number' ? data.position : 0;
			if (pos < 0 || !isFinite(pos)) pos = 0;
			self.position = pos;

			// 全是 data:/blob: 的列表只能用 HTML5
			if (self._hasWebOnly()) self.backend = 'html5';

			self.emit('list', self.tracks);
			self.emit('track', self.currentTrack());
			self.emit('mode', self.mode);
			self.emit('volume', self.volume);
			self.emit('state', self.getState());
		};

		var local = readStore();
		if (local) apply(local);

		if (wc && wc.fs) {
			try {
				wc.fs.readFile(STORE_KEY, 'utf8')
					.then(function (r) {
						if (!r || !r.content) return;
						var data;
						try { data = JSON.parse(r.content); } catch (e) { return; }
						if (!local) apply(data);
					})
					.catch(function () {});
			} catch (e) {}
		}
	};

	global.Player = Player;
	global.PlayerUtil = {
		fmtTime: fmtTime,
		uid: uid,
		MODES: MODES,
		whenWebcatReady: whenWebcatReady
	};

})(window);
