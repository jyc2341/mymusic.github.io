/*!
 * UI —— 新界面：首页 / 发现(搜索) / 播放页 / 我的 + 迷你播放条
 */
(function (global) {
	'use strict';

	var fmtTime = PlayerUtil.fmtTime;
	var $ = function (id) { return document.getElementById(id); };

	var el = {};
	var player;
	var dragging = false;
	var toastTimer = null;
	var currentView = 'home';
	var history = [];          // 页面返回栈

	document.addEventListener('DOMContentLoaded', function () {
		cacheEl();

		// 登录模块先初始化（要尽早注册 scheme 回调监听）
		if (global.Auth) global.Auth.init();

		player = new global.Player();
		player.init();
		bindPlayer();
		bindUI();
		bindAuth();
		loadFavs();
		loadHistory();
		switchView('home', true);

		// 未登录 -> 显示登录页并拦住播放
		applyLoginGate();

		// 推荐列表依赖网络：必须等 webcat 桥注入完成再请求，
		// 否则第一次请求会走浏览器 fetch 被跨域拦截（failed to fetch）
		waitBridge(function () {
			if (isLoggedIn()) loadRecommend(false);
		});
	});

	/* ================= 登录门禁 ================= */
	function isLoggedIn() {
		return !!(global.Auth && global.Auth.isLoggedIn());
	}

	/* 未登录时显示登录页 */
	function applyLoginGate() {
		var logged = isLoggedIn();
		el.loginPage.classList.toggle('hidden', logged);
		el.loginStatus.classList.add('hidden');

		if (logged) {
			renderAccount();

			// 等待原生桥就绪后：拉云端数据 + 加载推荐
			waitBridge(function () {
				pullCloudData().then(function () {
					loadRecommend(false);
				});
			});
		} else {
			renderLoginTip();
		}
	}

	/* 是否已正确配置真登录（PKCE 模式只需 Client ID） */
	function authConfigured() {
		var a = global.Auth;
		if (!a) return false;
		return !!(a.config.enabled && a.config.clientId);
	}

	function renderLoginTip() {
		var a = global.Auth;
		if (!a) {
			el.loginTip.textContent = '登录模块未加载';
			return;
		}
		if (authConfigured()) {
			el.loginTip.textContent = '登录即表示同意使用你的云仓账号标识。';
		} else {
			el.loginTip.textContent = '当前为本地体验模式：无需联网，数据保存在本机。';
		}
	}

	function showLoginStatus(msg) {
		el.loginStatus.textContent = msg || '';
		el.loginStatus.classList.toggle('hidden', !msg);
	}

	/* 绑定登录相关事件 */
	function bindAuth() {
		if (!global.Auth) return;

		// 退出登录
		if (el.btnLogout) {
			el.btnLogout.addEventListener('click', function () {
				if (!confirm('退出登录后需要重新登录才能听歌，确定退出？')) return;
				global.Auth.logout();
				try { player.pause(); } catch (e) {}
				applyLoginGate();
				toast('已退出登录');
			});
		}

		el.btnLogin.addEventListener('click', function () {
			var a = global.Auth;

			// 未配置真登录 -> 本地体验模式
			if (!authConfigured()) {
				showLoginStatus('正在以本地模式登录…');
				return a.handleCallback({ code: 'local' })
					.then(function () {
						applyLoginGate();
						toast('已登录（本地模式）');
					})
					.catch(function (err) {
						showLoginStatus(err.message || '登录失败');
					});
			}

			// 真 OAuth（PKCE）：跳转云仓授权页
			showLoginStatus('正在打开云仓授权页面…');
			try {
				Promise.resolve(a.login())
					.then(function (r) {
						if (r && r.ok === false) {
							showLoginStatus('无法打开授权页');
							return;
						}
						if (r && r.pkce === false) {
							showLoginStatus('当前环境不支持 PKCE，登录可能失败。请更新系统 WebView。');
							return;
						}
						showLoginStatus('已打开云仓授权页面，完成登录后会自动返回 App…');
					})
					.catch(function (e) {
						showLoginStatus('登录启动失败：' + (e.message || e));
					});
			} catch (e) {
				showLoginStatus('无法打开授权页：' + (e.message || e));
			}
		});

		// OAuth 回调（scheme 跳回）
		global.Auth.on('callback', function (params) {
			showLoginStatus('正在完成登录…');
			global.Auth.handleCallback(params)
				.then(function () {
					applyLoginGate();
					toast('登录成功');
				})
				.catch(function (err) {
					showLoginStatus(err.message || '登录失败');
				});
		});
	}

	/* 我的页：渲染账号信息 */
	function renderAccount() {
		if (!el.mineAccount) return;

		var u = global.Auth ? global.Auth.getUser() : null;
		if (!u) {
			el.mineAccount.classList.add('hidden');
			return;
		}

		el.mineAccount.classList.remove('hidden');
		el.accName.textContent = u.username || '用户';
		el.accSub.textContent = (global.Auth.isLocalMode() ? '本地模式' : '云仓账号') +
			(u.role === 'admin' ? ' · 管理员' : '');
	}

	/* 播放前的登录检查 */
	function requireLogin() {
		if (isLoggedIn()) return true;
		applyLoginGate();
		toast('请先登录');
		return false;
	}

	/* 等 window.webcat 就绪后再执行（最多等 8 秒） */
	function waitBridge(cb) {
		if (global.webcat && global.webcat.network) return cb();

		var waited = 0;
		var timer = setInterval(function () {
			if (global.webcat && global.webcat.network) {
				clearInterval(timer);
				cb();
				return;
			}
			waited += 50;
			if (waited >= 8000) {
				clearInterval(timer);
				console.warn('webcat 未在 8 秒内就绪');
				cb();
			}
		}, 50);
	}

	function cacheEl() {
		[
			'topbar', 'btnBack', 'tbTitle', 'btnSearchTop',
			'loginPage', 'btnLogin', 'loginStatus', 'loginTip',
			'mineAccount', 'accName', 'accSub', 'btnLogout',
			'viewHome', 'viewSearch', 'viewPlayer', 'viewMine',
			'quickPlay', 'quickRandom', 'quickCount', 'recGrid', 'recTip', 'moreRecommend',
			'btnSearchHome', 'homeMine', 'btnAddFromHome',
			'searchInput', 'searchClear', 'sourceTabs', 'chartChips', 'hotWords',
			'onlineStatus', 'searchList', 'plScroll', 'playlistRefresh',
			'plCurrent', 'plCurrentName', 'plCurrentBack', 'discoverZone',
			'playerBg', 'coverArt', 'coverInner', 'coverText',
			'coverStage', 'lyricStage', 'lyricScroll', 'lyricInner', 'lyricHint', 'lyricBack',
			'pTitle', 'pArtist', 'seek', 'curTime', 'totalTime',
			'btnMode', 'btnPrev', 'btnPlay', 'btnNext', 'btnQueue',
			'iconPlay', 'iconPause', 'btnVolume', 'volumeRow', 'volume',
			'btnFav', 'iconFavOff', 'iconFavOn', 'favText', 'btnTimer', 'timerText',
			'timerMask', 'timerOpts', 'timerStatus', 'timerCancel', 'timerClose',
			'mineTabs', 'paneFav', 'paneAll', 'favList', 'favEmpty',
			'favCount', 'allBadge', 'favBadge',
			'list', 'listEmpty', 'listCount', 'btnAdd', 'btnPlayAll', 'btnClear',
			'miniBar', 'miniCover', 'miniTap', 'miniTitle', 'miniArtist',
			'miniPlay', 'miniNext', 'miniIconPlay', 'miniIconPause', 'miniProgress',
			'queueMask', 'queueList', 'queueEmpty', 'queueCount', 'queueClose',
			'addMask', 'pickOnline', 'pickLocal', 'pickUrl', 'pickPaste', 'addCancel',
			'urlMask', 'urlInput', 'urlTitle', 'urlCancel', 'urlOk',
			'tabbar', 'toast'
		].forEach(function (id) { el[id] = $(id); });
	}

	/* ================= 视图切换 ================= */
	var VIEW_TITLE = { home: 'My music', search: '发现音乐', mine: '我的音乐', player: '正在播放' };
	var VIEW_EL = { home: 'viewHome', search: 'viewSearch', player: 'viewPlayer', mine: 'viewMine' };

	function switchView(name, replace) {
		if (name === currentView) return;

		if (!replace && currentView) history.push(currentView);
		currentView = name;

		Object.keys(VIEW_EL).forEach(function (v) {
			el[VIEW_EL[v]].classList.toggle('hidden', v !== name);
		});

		el.tbTitle.textContent = VIEW_TITLE[name] || 'My music';
		el.topbar.classList.toggle('show-back', name === 'player');

		Array.prototype.forEach.call(el.tabbar.children, function (t) {
			t.classList.toggle('active', t.getAttribute('data-view') === name);
		});

		// 迷你条：播放页隐藏（播放页本身就是全屏播放器）
		el.miniBar.classList.toggle('hide', name === 'player');

		if (name === 'search') {
			ensureSearchInit();
			setTimeout(function () { el.searchInput.focus(); }, 220);
		}
	}

	function goBack() {
		var prev = history.pop() || 'home';
		switchView(prev, true);
	}

	/* ================= 收藏 ================= */
	var FAV_KEY = 'fav_songs.json';
	var favs = [];        // [{songId,title,artist,url,duration}]
	var mineTab = 'fav';  // 'fav' | 'all'

	function favKeyOf(t) {
		if (!t) return '';
		// 优先用平台 id，其次用音频地址，最后才用歌名
		if (t.songId) return 'n' + t.songId;
		if (t.rid) return 'i' + t.rid;
		return t.url || t.path || t.title || '';
	}

	function isFav(t) {
		var k = favKeyOf(t);
		if (!k) return false;
		return favs.some(function (f) { return favKeyOf(f) === k; });
	}

	function loadFavs() {
		try {
			var raw = localStorage.getItem(FAV_KEY);
			favs = raw ? JSON.parse(raw) : [];
			if (!Array.isArray(favs)) favs = [];
		} catch (e) {
			favs = [];
		}
		renderFavs();
	}

	function saveFavs() {
		try {
			localStorage.setItem(FAV_KEY, JSON.stringify(favs));
		} catch (e) {}

		var wc = player && player.webcat;
		if (wc && wc.fs) {
			try {
				wc.fs.writeFile(FAV_KEY, JSON.stringify(favs)).catch(function () {});
			} catch (e) {}
		}

		// 同步到云仓（未登录时跳过）
		syncCloudFavs();
	}

	/* ---------- 云同步：收藏 ---------- */
	var syncTimer = {};

	function syncCloudFavs() {
		if (!global.Cloud || !isLoggedIn()) return;

		clearTimeout(syncTimer.favs);
		syncTimer.favs = setTimeout(function () {
			global.Cloud.saveFavs(favs).catch(function (err) {
				console.warn('收藏同步失败', err);
			});
		}, 800);
	}

	function syncCloudPlaylist() {
		if (!global.Cloud || !isLoggedIn()) return;

		clearTimeout(syncTimer.list);
		syncTimer.list = setTimeout(function () {
			global.Cloud.savePlaylist(player.tracks).catch(function (err) {
				console.warn('播放列表同步失败', err);
			});
		}, 1200);
	}

	/* 登录后从云端拉取用户数据 */
	function pullCloudData() {
		if (!global.Cloud || !isLoggedIn()) return Promise.resolve();

		return global.Cloud.ensureTables()
			.then(function () {
				return Promise.all([
					global.Cloud.loadFavs().catch(function () { return null; }),
					global.Cloud.loadPlaylist().catch(function () { return null; }),
					global.Cloud.loadPrefs().catch(function () { return null; })
				]);
			})
			.then(function (res) {
				var cloudFavs = res[0];
				var cloudList = res[1];
				var cloudPrefs = res[2];

				// 收藏：云端有数据就用云端（以云端为准）
				if (cloudFavs && cloudFavs.length) {
					favs = cloudFavs;
					try { localStorage.setItem(FAV_KEY, JSON.stringify(favs)); } catch (e) {}
					renderFavs();
					renderFavButton();
				}

				// 播放列表：本地为空时才用云端的（避免覆盖用户刚添加的歌）
				if (cloudList && cloudList.length && !player.tracks.length) {
					player.addTracks(cloudList);
				}

				// 偏好：合并（取较大权重）
				if (cloudPrefs) {
					Object.keys(cloudPrefs).forEach(function (name) {
						var cur = prefArtists[name] || 0;
						prefArtists[name] = Math.max(cur, cloudPrefs[name] || 0);
					});
					saveHistory();
				}

				toast('已同步云端数据');
			})
			.catch(function (err) {
				console.warn('拉取云端数据失败', err);
			});
	}

	function toggleFav(track) {
		if (!track) { toast('还没有播放歌曲'); return; }
		var k = favKeyOf(track);
		if (!k) return;

		var i = -1;
		for (var n = 0; n < favs.length; n++) {
			if (favKeyOf(favs[n]) === k) { i = n; break; }
		}

		if (i >= 0) {
			favs.splice(i, 1);
			toast('已取消收藏');
		} else {
			favs.unshift({
				songId: track.songId || '',
				rid: track.rid || '',
				origin: track.origin || '',
				cover: track.cover || '',
				title: track.title,
				artist: track.artist,
				url: track.url || '',
				path: track.path || '',
				source: track.source || ''
			});
			toast('已加入我喜欢的音乐');

			// 收藏 = 强偏好信号（权重 +3），下次推荐更准
			recordPlay(track, 3);
		}

		saveFavs();
		renderFavs();
		renderFavButton();
		markCurrent();
	}

	function renderFavButton() {
		var t = player.currentTrack();
		var on = t ? isFav(t) : false;
		el.btnFav.classList.toggle('on', on);
		el.iconFavOff.classList.toggle('hidden', on);
		el.iconFavOn.classList.toggle('hidden', !on);
		el.favText.textContent = on ? '已收藏' : '收藏';
	}

	function renderFavs() {
		el.favCount.textContent = favs.length;
		el.favBadge.textContent = favs.length;
		el.favEmpty.classList.toggle('hidden', favs.length > 0);
		if (!el.favList) return;

		el.favList.innerHTML = '';
		favs.forEach(function (f, i) {
			var row = buildSongRow(
				{ title: f.title, artist: f.artist, cover: f.cover || '', id: 'fav_' + i },
				i,
				{ listType: 'fav', favHeart: true }
			);
			el.favList.appendChild(row);
		});
	}

	/* 点收藏列表里的歌：加入播放列表并播放 */
	function playFavAt(index) {
		var f = favs[index];
		if (!f) return;

		if (!(f.url || f.path)) {
			toast('这首歌已失效');
			return;
		}

		player.addTracks([{
			title: f.title,
			artist: f.artist,
			url: f.url,
			path: f.path,
			source: f.source,
			songId: f.songId,
			rid: f.rid,
			origin: f.origin,
			cover: f.cover
		}]);

		var k = favKeyOf(f);
		var target = -1;
		player.tracks.forEach(function (t, i) {
			if (favKeyOf(t) === k) target = i;
		});
		if (target >= 0) player.play(target);
	}

	/* 我的页 tab 切换 */
	function switchMineTab(tab) {
		mineTab = tab;
		Array.prototype.forEach.call(el.mineTabs.children, function (b) {
			b.classList.toggle('active', b.getAttribute('data-tab') === tab);
		});
		el.paneFav.classList.toggle('hidden', tab !== 'fav');
		el.paneAll.classList.toggle('hidden', tab !== 'all');
		markCurrent();
	}

	/* ================= 睡眠定时 ================= */
	var sleep = {
		mode: 'off',       // 'off' | 'minutes' | 'endOfTrack'
		endAt: 0,          // 目标时间戳
		timer: null,
		tick: null
	};

	function openTimer() {
		openSheet(el.timerMask);
		renderTimerState();
	}

	function renderTimerState() {
		Array.prototype.forEach.call(el.timerOpts.children, function (b) {
			var v = b.getAttribute('data-min');
			var active = false;
			if (sleep.mode === 'endOfTrack' && v === 'end') active = true;
			if (sleep.mode === 'minutes' && v !== 'end') {
				active = Number(v) === sleep.totalMin;
			}
			b.classList.toggle('active', active);
		});

		if (sleep.mode === 'minutes' && sleep.endAt) {
			var left = Math.max(0, sleep.endAt - Date.now());
			el.timerStatus.classList.remove('hidden');
			el.timerStatus.textContent = '还剩 ' + fmtLeft(left) + ' 自动停止';
			el.timerCancel.classList.remove('hidden');
		} else if (sleep.mode === 'endOfTrack') {
			el.timerStatus.classList.remove('hidden');
			el.timerStatus.textContent = '当前歌曲播放结束后停止';
			el.timerCancel.classList.remove('hidden');
		} else {
			el.timerStatus.classList.add('hidden');
			el.timerCancel.classList.add('hidden');
		}
	}

	function fmtLeft(ms) {
		var s = Math.ceil(ms / 1000);
		var m = Math.floor(s / 60);
		s = s % 60;
		return m + ':' + (s < 10 ? '0' : '') + s;
	}

	function setSleepTimer(min) {
		clearSleep();

		if (min === 'end') {
			sleep.mode = 'endOfTrack';
			toast('播完当前歌曲后停止');
		} else {
			var minutes = Number(min);
			sleep.mode = 'minutes';
			sleep.totalMin = minutes;
			sleep.endAt = Date.now() + minutes * 60000;

			sleep.timer = setTimeout(function () {
				stopForSleep();
			}, minutes * 60000);

			// 每 20 秒刷新弹层上的倒计时 + 按钮文字
			sleep.tick = setInterval(function () {
				updateTimerLabel();
				if (!el.timerMask.classList.contains('hidden')) renderTimerState();
			}, 20000);

			toast(minutes + ' 分钟后停止播放');
		}

		updateTimerLabel();
		renderTimerState();
	}

	function clearSleep() {
		if (sleep.timer) clearTimeout(sleep.timer);
		if (sleep.tick) clearInterval(sleep.tick);
		sleep.timer = null;
		sleep.tick = null;
		sleep.mode = 'off';
		sleep.endAt = 0;
		sleep.totalMin = 0;
		updateTimerLabel();
	}

	function stopForSleep() {
		clearSleep();
		if (player.playing) player.pause();
		toast('睡眠定时已到，已停止播放');
		renderTimerState();
	}

	function updateTimerLabel() {
		if (!el.timerText) return;

		if (sleep.mode === 'minutes' && sleep.endAt) {
			var left = Math.max(0, sleep.endAt - Date.now());
			el.timerText.textContent = fmtLeft(left);
			el.btnTimer.classList.add('timer-on');
		} else if (sleep.mode === 'endOfTrack') {
			el.timerText.textContent = '播完停止';
			el.btnTimer.classList.add('timer-on');
		} else {
			el.timerText.textContent = '定时';
			el.btnTimer.classList.remove('timer-on');
		}
	}

	/* 播完当前曲时检查 */
	function onTrackEndedForSleep() {
		if (sleep.mode === 'endOfTrack') {
			clearSleep();
			setTimeout(function () {
				if (player.playing) player.pause();
				toast('睡眠定时已到，已停止播放');
			}, 300);
		}
	}

	/* ================= 歌词 ================= */
	var lyric = {
		lines: [],        // [{time, text}]
		activeIndex: -1,
		loadedFor: '',    // 已加载歌词对应的曲目标识
		show: false,      // 当前是否显示歌词
		userScrolled: false,
		scrollTimer: null
	};

	/* LRC 解析："[00:12.34]歌词" 可能一行多时间戳 */
	function parseLrc(text) {
		if (!text) return [];
		var out = [];
		var lines = text.split(/\r?\n/);

		for (var i = 0; i < lines.length; i++) {
			var raw = lines[i];
			if (!raw) continue;

			var tags = raw.match(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g);
			if (!tags) {
				// 无时间轴：作为纯文本歌词，时间设 -1
				var plain = raw.replace(/\[[^\]]*\]/g, '').trim();
				if (plain) out.push({ time: -1, text: plain, plain: true });
				continue;
			}

			var content = raw.replace(/\[[^\]]*\]/g, '').trim();
			if (!content) continue;

			for (var k = 0; k < tags.length; k++) {
				var m = tags[k].match(/\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/);
				if (!m) continue;
				var min = parseInt(m[1], 10);
				var sec = parseInt(m[2], 10);
				var ms = m[3] ? parseInt((m[3] + '00').slice(0, 3), 10) : 0;
				out.push({
					time: min * 60000 + sec * 1000 + ms,
					text: content
				});
			}
		}

		// 按时间排序（纯文本项的 time=-1 会被排到最前，稍后单独处理）
		var timed = out.filter(function (x) { return x.time >= 0; });
		var plains = out.filter(function (x) { return x.time < 0; });

		timed.sort(function (a, b) { return a.time - b.time; });

		// 全都没有时间轴 -> 当纯文本显示
		if (!timed.length) return plains;
		return timed;
	}

	/* 加载当前曲目的歌词 */
	function loadLyric(track) {
		if (!track) {
			lyric.lines = [];
			lyric.loadedFor = '';
			renderLyricEmpty('还没有播放歌曲');
			return;
		}

		var key = track.url || track.path || track.title;
		if (lyric.loadedFor === key) return;
		lyric.loadedFor = key;
		lyric.lines = [];
		lyric.activeIndex = -1;

		lyricInnerShowLoading();

		if (!global.OnlineMusic) {
			renderLyricEmpty('歌词模块未加载');
			return;
		}

		global.OnlineMusic.fetchLyric(
			track.songId || '',
			track.title,
			track.artist,
			track.origin || '',
			track.rid || ''
		)
			.then(function (res) {
				// 期间切歌了，丢弃结果
				if (lyric.loadedFor !== key) return;

				if (!res || !res.lrc) {
					renderLyricEmpty('暂时没有这首歌的歌词');
					return;
				}
				var parsed = parseLrc(res.lrc);
				if (!parsed.length) {
					renderLyricEmpty('暂时没有这首歌的歌词');
					return;
				}
				lyric.lines = parsed;
				renderLyric();
				// 立刻按当前进度定位
				syncLyric(player.position || 0, true);
			})
			.catch(function (err) {
				console.warn('歌词加载失败', err);
				if (lyric.loadedFor === key) renderLyricEmpty('歌词加载失败');
			});
	}

	function lyricInnerShowLoading() {
		el.lyricInner.innerHTML = '<div class="lyric-loading">歌词加载中</div>';
	}

	function renderLyricEmpty(msg) {
		el.lyricInner.innerHTML = '<p class="lyric-empty">' + msg + '</p>';
		lyric.lines = [];
		lyric.activeIndex = -1;
	}

	function renderLyric() {
		el.lyricInner.innerHTML = '';
		lyric.activeIndex = -1;

		lyric.lines.forEach(function (line, i) {
			var p = document.createElement('p');
			p.className = 'lyric-line' + (line.plain ? ' plain' : '');
			p.textContent = line.text;
			p.setAttribute('data-index', i);

			// 点歌词跳转
			if (line.time >= 0) {
				p.addEventListener('click', function () {
					player.seekTo(line.time);
					syncLyric(line.time, true);
				});
			}

			el.lyricInner.appendChild(p);
		});
	}

	/* 按播放进度同步高亮 */
	function syncLyric(pos, force) {
		if (!lyric.lines.length) return;
		var ms = pos || 0;

		// 纯文本歌词：不跟随滚动
		if (lyric.lines[0].plain) return;

		var idx = -1;
		for (var i = lyric.lines.length - 1; i >= 0; i--) {
			if (lyric.lines[i].time >= 0 && lyric.lines[i].time <= ms) {
				idx = i;
				break;
			}
		}

		if (idx === lyric.activeIndex && !force) return;
		lyric.activeIndex = idx;

		var rows = el.lyricInner.querySelectorAll('.lyric-line');

		// 清掉所有高亮，再点亮当前行（避免旧行残留）
		for (var k = 0; k < rows.length; k++) {
			var isCur = Number(rows[k].getAttribute('data-index')) === idx;
			if (rows[k].classList.contains('active') !== isCur) {
				rows[k].classList.toggle('active', isCur);
			}
		}

		if (idx >= 0 && rows[idx]) {
			centerLine(rows[idx]);
		}
	}

	/**
	 * 用 translateY 让当前行固定停在容器正中间。
	 * 这样「当前这句」的位置永远不变，是歌词整体在往上走，
	 * 和网易云 / QQ音乐等正经播放器一致。
	 */
	function centerLine(node) {
		var box = el.lyricScroll;
		if (!box || !node) return;

		// 歌词区不可见时不做任何计算（隐藏元素尺寸都是 0，算了也是错的）
		if (el.lyricStage.classList.contains('hidden')) return;

		var boxH = box.clientHeight || 0;
		if (!boxH) {
			if (lyric._centerRetry !== node) {
				lyric._centerRetry = node;
				requestAnimationFrame(function () {
					if (lyric._centerRetry === node) {
						lyric._centerRetry = null;
						centerLine(node);
					}
				});
			}
			return;
		}

		var lineTop = node.offsetTop || 0;
		var lineH = node.offsetHeight || 0;

		// 行还没排版（高度 0）时跳过，等下次 progress 再说
		if (!lineH) return;

		var offset = boxH / 2 - lineTop - lineH / 2;
		el.lyricInner.style.transform = 'translate3d(0,' + offset + 'px,0)';
	}

	/* 封面 / 歌词 切换 */
	function toggleLyricView() {
		lyric.show = !lyric.show;

		el.coverStage.classList.toggle('hidden', lyric.show);
		el.lyricStage.classList.toggle('hidden', !lyric.show);

		if (lyric.show) {
			var t = player.currentTrack();
			loadLyric(t);
			// 进入歌词页时立刻定位一次
			setTimeout(function () {
				syncLyric(player.position || 0, true);
			}, 60);
		}
	}

	/* ================= 播放器事件 ================= */
	function bindPlayer() {
		player.on('notice', function (msg) { toast(msg); });
		player.on('list', function () {
			renderAllLists();
			syncCloudPlaylist();   // 列表有变化就同步到云端
		});
		player.on('track', function (t) { renderTrack(t); });
		player.on('state', function (s) { renderState(s); });

		// 记录播放偏好：只有真正换歌时才记一次（暂停/续播不重复记）
		player.on('track', function (t) {
			if (!t) return;
			var key = (t.songId || t.rid || t.url || t.title) + '';
			if (key === recommendLastKey) return;
			recommendLastKey = key;

			// 稍等确认真的在播，再计入偏好（避免误点也污染推荐）
			setTimeout(function () {
				if (player.currentTrack() !== t) return;
				recordPlay(t, 1);
			}, 4000);
		});

		player.on('progress', function (p) {
			if (dragging) return;

			// 分别保护：任何一个环节出错都不能影响进度条更新
			try { setElapsed(p.position, p.duration); } catch (e) { console.warn('更新进度失败', e); }
			try { syncLyric(p.position); } catch (e) { console.warn('同步歌词失败', e); }

			// 「播完当前曲」定时：进度走到结尾即停
			try {
				if (sleep.mode === 'endOfTrack' && p.duration > 0 &&
					p.position >= p.duration - 600) {
					onTrackEndedForSleep();
				}
			} catch (e) {}
		});
		player.on('mode', function (mode) {
			el.btnMode.classList.toggle('on', mode !== 'list');
			toast({ list: '列表循环', one: '单曲循环', shuffle: '随机播放' }[mode] || '');
		});
		player.on('volume', function (v) {
			el.volume.value = Math.round(v * 100);
			paintRange(el.volume);
		});
	}

	/* ================= 界面事件 ================= */
	function bindUI() {
		// tabbar
		Array.prototype.forEach.call(el.tabbar.children, function (tab) {
			tab.addEventListener('click', function () {
				history = [];
				switchView(tab.getAttribute('data-view'), true);
			});
		});

		// 顶栏
		el.btnBack.addEventListener('click', goBack);
		el.btnSearchTop.addEventListener('click', function () {
			history = [];
			switchView('search', true);
		});

		// 首页
		el.btnSearchHome.addEventListener('click', function () {
			history = [currentView];
			switchView('search');
		});

		el.quickPlay.addEventListener('click', function () {
			if (!player.tracks.length) { openSheet(el.addMask); return; }
			if (player.mode !== 'shuffle') player.setMode('shuffle');
			player.play(Math.floor(Math.random() * player.tracks.length), true);
		});

		el.quickRandom.addEventListener('click', function () { loadRecommend(true); });
		el.moreRecommend.addEventListener('click', function () { loadRecommend(true); });
		el.btnAddFromHome.addEventListener('click', function () { openSheet(el.addMask); });

		// 迷你条
		el.miniTap.addEventListener('click', function () {
			if (!player.tracks.length) { openSheet(el.addMask); return; }
			history = [currentView];
			switchView('player');
		});
		el.miniPlay.addEventListener('click', function () {
			if (!requireLogin()) return;
			if (!player.tracks.length) { openSheet(el.addMask); return; }
			player.playPause();
		});
		el.miniNext.addEventListener('click', function () {
			if (!requireLogin()) return;
			player.next();
		});

		// 播放页
		el.btnPlay.addEventListener('click', function () {
			if (!requireLogin()) return;
			if (!player.tracks.length) { openSheet(el.addMask); return; }
			player.playPause();
		});

		// 封面 <-> 歌词 切换
		el.coverStage.addEventListener('click', function () {
			toggleLyricView();
		});

		el.lyricStage.addEventListener('click', function (e) {
			// 点歌词行 = 跳到该时间点，不切换视图
			var line = e.target.closest('.lyric-line');
			if (line) return;
			// 点到其他地方（空白、遮罩区）才切回封面
			toggleLyricView();
		});

		// 明确的「返回封面」按钮
		if (el.lyricBack) {
			el.lyricBack.addEventListener('click', function (e) {
				e.stopPropagation();
				if (lyric.show) toggleLyricView();
			});
		}

		el.btnPrev.addEventListener('click', function () { player.prev(); });
		el.btnNext.addEventListener('click', function () { player.next(); });

		el.btnMode.addEventListener('click', function () {
			var order = ['list', 'one', 'shuffle'];
			player.setMode(order[(order.indexOf(player.mode) + 1) % order.length]);
		});

		el.btnQueue.addEventListener('click', openQueue);

		el.btnVolume.addEventListener('click', function () {
			el.volumeRow.classList.toggle('hidden');
		});
		el.volume.addEventListener('input', function () {
			paintRange(el.volume);
			player.setVolume(Number(el.volume.value) / 100);
		});

		el.seek.addEventListener('input', function () {
			dragging = true;
			var d = player.duration || 0;
			el.curTime.textContent = fmtTime((Number(el.seek.value) / 1000) * d);
			paintRange(el.seek);
		});

		el.seek.addEventListener('change', function () {
			var d = player.duration || 0;
			player.seekTo((Number(el.seek.value) / 1000) * d);
			dragging = false;
		});

		// 我的
		el.btnAdd.addEventListener('click', function () { openSheet(el.addMask); });
		el.btnPlayAll.addEventListener('click', function () {
			if (!player.tracks.length) { openSheet(el.addMask); return; }
			player.play(0, true);
			history = [currentView];
			switchView('player');
		});
		el.btnClear.addEventListener('click', function () {
			if (!player.tracks.length) return;
			if (!confirm('清空整个播放列表？')) return;
			player.clear();
			toast('列表已清空');
		});

		// 收藏 / 播放列表 切换
		Array.prototype.forEach.call(el.mineTabs.children, function (b) {
			b.addEventListener('click', function () {
				switchMineTab(b.getAttribute('data-tab'));
			});
		});

		// 播放页：收藏
		el.btnFav.addEventListener('click', function () {
			toggleFav(player.currentTrack());
		});

		// 播放页：睡眠定时
		el.btnTimer.addEventListener('click', openTimer);
		el.timerClose.addEventListener('click', function () { closeSheet(el.timerMask); });
		el.timerMask.addEventListener('click', function (e) {
			if (e.target === el.timerMask) closeSheet(el.timerMask);
		});
		el.timerCancel.addEventListener('click', function () {
			clearSleep();
			renderTimerState();
			toast('已取消定时');
		});
		Array.prototype.forEach.call(el.timerOpts.children, function (b) {
			b.addEventListener('click', function () {
				setSleepTimer(b.getAttribute('data-min'));
			});
		});

		// 队列
		el.queueClose.addEventListener('click', function () { closeSheet(el.queueMask); });
		el.queueMask.addEventListener('click', function (e) {
			if (e.target === el.queueMask) closeSheet(el.queueMask);
		});

		// 添加弹层
		el.addCancel.addEventListener('click', function () { closeSheet(el.addMask); });
		el.addMask.addEventListener('click', function (e) {
			if (e.target === el.addMask) closeSheet(el.addMask);
		});
		el.pickOnline.addEventListener('click', function () {
			closeSheet(el.addMask);
			history = [currentView];
			switchView('search');
		});
		el.pickLocal.addEventListener('click', function () {
			closeSheet(el.addMask);
			pickLocalMusic();
		});
		el.pickUrl.addEventListener('click', function () {
			closeSheet(el.addMask);
			el.urlInput.value = '';
			el.urlTitle.value = '';
			openSheet(el.urlMask);
			setTimeout(function () { el.urlInput.focus(); }, 220);
		});
		el.pickPaste.addEventListener('click', function () {
			closeSheet(el.addMask);
			pasteFromClipboard();
		});

		// 链接弹层
		el.urlCancel.addEventListener('click', function () { closeSheet(el.urlMask); });
		el.urlMask.addEventListener('click', function (e) {
			if (e.target === el.urlMask) closeSheet(el.urlMask);
		});
		el.urlOk.addEventListener('click', addUrlTrack);
		el.urlInput.addEventListener('keydown', function (e) {
			if (e.key === 'Enter') addUrlTrack();
		});

		// 搜索
		el.searchInput.addEventListener('keydown', function (e) {
			if (e.key === 'Enter') { e.preventDefault(); doSearch(); }
		});
		el.searchInput.addEventListener('input', function () {
			el.searchClear.classList.toggle('hidden', !el.searchInput.value);
		});
		el.searchClear.addEventListener('click', function () {
			el.searchInput.value = '';
			el.searchClear.classList.add('hidden');
			el.searchList.innerHTML = '';
			setStatus('');
			clearPlaylistState();
			setDiscoverVisible(true);
			renderHotWords();
		});

		Array.prototype.forEach.call(el.sourceTabs.children, function (btn) {
			btn.addEventListener('click', function () {
				switchSource(btn.getAttribute('data-source'));
			});
		});

		// 歌单
		el.playlistRefresh.addEventListener('click', function () { loadPlaylists(true); });
		el.plCurrentBack.addEventListener('click', backToPlaylists);

		// 列表事件委托
		bindListEvents(el.list);
		bindListEvents(el.queueList);
		bindListEvents(el.searchList);

		// 前后台同步
		document.addEventListener('visibilitychange', function () {
			if (document.visibilityState !== 'visible') {
				// 切后台：只做轻量保存，绝不改动播放器的 position / playing
				// （原生播放器在后台照常播放，篡改状态会导致回前台后错乱）
				return;
			}

			// 回前台：只做界面刷新，不碰 player 的核心状态
			if (player.backend === 'html5') {
				var audio = player._audio;
				if (audio && audio.duration && isFinite(audio.duration)) {
					setElapsed((audio.currentTime || 0) * 1000, audio.duration * 1000);
				}
				renderState({
					playing: !!player.playing,
					mode: player.mode
				});
			} else if (player.backend === 'native' && player.webcat) {
				try {
					var s = player.webcat.mediaSession.getState();
					if (s && s.ok) {
						player.position = typeof s.position === 'number' ? s.position : player.position;
						player.playing = !!s.playing;
						if (typeof s.duration === 'number' && s.duration > 0) {
							player.duration = s.duration;
						}
						renderState(player.getState());
						syncLyric(player.position);
					}
				} catch (e) {}
			}
		});
	}

	/* 把在线搜索结果转成播放器曲目结构（区分音源平台） */
	function trackPayload(song) {
		var fromInmp3 = song.origin === 'inmp3';
		return {
			title: song.title,
			artist: song.artist,
			url: song.url,
			cover: song.cover || '',
			album: song.album || '',
			duration: song.duration || 0,
			// IN音乐：id 是 rid；网易云：id 是 songId
			songId: fromInmp3 ? '' : (song.id || ''),
			rid: fromInmp3 ? (song.id || '') : '',
			origin: fromInmp3 ? 'inmp3' : 'netease'
		};
	}

	/* 曲目行点击 / 删除 */
	function bindListEvents(root) {
		if (!root) return;
		root.addEventListener('click', function (e) {
			var favBtn = e.target.closest('.song-fav');
			var delBtn = e.target.closest('.song-act');
			var row = e.target.closest('.song-item');
			if (!row) return;

			var idx = Number(row.getAttribute('data-index'));
			var listType = row.getAttribute('data-list');

			// 收藏按钮
			if (favBtn) {
				e.stopPropagation();
				if (listType === 'fav') {
					// 收藏列表里点红心 = 取消收藏
					var f = favs[idx];
					if (f) {
						favs.splice(idx, 1);
						saveFavs();
						renderFavs();
						renderFavButton();
						toast('已取消收藏');
					}
				} else if (listType === 'search') {
					var s = online.results[idx];
					if (s) {
						toggleFav({ title: s.title, artist: s.artist, url: s.url, songId: s.id || '' });
						renderSearchResults(online.results);   // 刷新心形
					}
				} else {
					toggleFav(player.tracks[idx]);
				}
				return;
			}

			// 删除
			if (delBtn) {
				e.stopPropagation();
				var id = row.getAttribute('data-id');
				if (id) player.removeTrack(id);
				return;
			}

			if (listType === 'search') {
				var song = online.results[idx];
				if (!song) return;
				player.addTracks([trackPayload(song)]);
				var target = -1;
				player.tracks.forEach(function (t, i) {
					if (t.url === song.url) target = i;
				});
				if (target >= 0) player.play(target);
				toast('正在播放');
				return;
			}

			if (listType === 'fav') {
				playFavAt(idx);
				return;
			}

			if (idx === player.index && player.playing) player.pause();
			else if (idx === player.index) player.play();
			else player.play(idx);
		});
	}

	/* ================= 渲染 ================= */
	function renderTrack(t) {
		if (!t) {
			el.pTitle.textContent = '还没有播放歌曲';
			el.pArtist.textContent = '去首页挑一首吧';
			el.coverText.textContent = '♪';
			el.coverInner.style.backgroundImage = '';
			el.miniTitle.textContent = '还没有播放歌曲';
			el.miniArtist.textContent = '点这里开始';
			el.miniCover.textContent = '♪';
			el.miniCover.style.backgroundImage = '';
			el.miniProgress.style.width = '0%';
			el.curTime.textContent = '00:00';
			el.totalTime.textContent = '00:00';
			el.seek.value = 0;
			paintRange(el.seek);
			loadLyric(null);
			markCurrent();
			return;
		}

		var initial = initialOf(t.title);
		el.pTitle.textContent = t.title;
		el.pArtist.textContent = t.artist || '未知歌手';
		el.miniTitle.textContent = t.title;
		el.miniArtist.textContent = t.artist || '未知歌手';

		// 封面：有图用图，没图显示首字母
		var cover = t.cover || '';
		applyCover(el.coverInner, el.coverText, cover, initial);
		applyCover(el.miniCover, null, cover, initial);

		// 换歌就载入新歌词（已加载过会跳过）
		loadLyric(t);
		renderFavButton();
		markCurrent();
	}

	/* 把封面图铺到元素上；失败或为空则回退到首字母 */
	function applyCover(imgBox, textEl, url, initial) {
		if (!imgBox) return;

		if (!url) {
			imgBox.style.backgroundImage = '';
			if (textEl) textEl.textContent = initial;
			if (!textEl) imgBox.textContent = initial;
			return;
		}

		// 先显示首字母，图加载好后再切换，避免闪烁空白
		if (textEl) textEl.textContent = initial;

		var probe = new Image();
		probe.onload = function () {
			imgBox.style.backgroundImage = 'url("' + url + '")';
			imgBox.style.backgroundSize = 'cover';
			imgBox.style.backgroundPosition = 'center';
			if (textEl) textEl.textContent = '';
		};
		probe.onerror = function () {
			imgBox.style.backgroundImage = '';
			if (textEl) textEl.textContent = initial;
		};
		probe.src = url;
	}

	function renderState(s) {
		s = s || {};

		// 逐个保护：某个图标元素缺失不能让整个状态更新挂掉
		try {
			el.iconPlay.classList.toggle('hidden', !!s.playing);
			el.iconPause.classList.toggle('hidden', !s.playing);
			el.miniIconPlay.classList.toggle('hidden', !!s.playing);
			el.miniIconPause.classList.toggle('hidden', !s.playing);
			el.coverArt.classList.toggle('playing', !!s.playing);
			el.btnMode.classList.toggle('on', s.mode !== 'list');
		} catch (e) {
			console.warn('更新播放状态图标失败', e);
		}

		// 状态里没带进度时，沿用播放器里已有的值，不要归零
		var pos = typeof s.position === 'number' ? s.position : player.position;
		var dur = typeof s.duration === 'number' ? s.duration : player.duration;
		if (!dragging) {
			try { setElapsed(pos, dur); } catch (e) { console.warn('更新进度失败', e); }
		}

		try { markCurrent(); } catch (e) {}
	}

	function setElapsed(pos, dur) {
		var p = pos || 0;
		var d = dur || 0;

		el.curTime.textContent = fmtTime(p);
		el.totalTime.textContent = d > 0 ? fmtTime(d) : '--:--';

		var ratio = d > 0 ? Math.min(1, p / d) : (p % 60000) / 60000;
		el.miniProgress.style.width = (ratio * 100).toFixed(2) + '%';

		if (dragging) return;
		el.seek.value = d > 0 ? Math.min(1000, (p / d) * 1000) : ratio * 1000;
		paintRange(el.seek);
	}

	function paintRange(input) {
		var min = Number(input.min || 0);
		var max = Number(input.max || 100);
		var v = Number(input.value || 0);
		var p = max > min ? ((v - min) / (max - min)) * 100 : 0;
		input.style.setProperty('--p', p.toFixed(2) + '%');
	}

	function initialOf(title) {
		if (!title) return '♪';
		return title.trim().charAt(0).toUpperCase();
	}

	function markCurrent() {
		document.querySelectorAll('.song-item').forEach(function (row) {
			if (row.getAttribute('data-list') === 'search') return;
			var idx = Number(row.getAttribute('data-index'));
			var cur = idx === player.index;
			row.classList.toggle('current', cur);

			var idxCell = row.querySelector('.song-idx');
			if (!idxCell) return;
			if (cur && player.playing) {
				idxCell.innerHTML = '<span class="playing-bars"><i></i><i></i><i></i></span>';
			} else {
				idxCell.textContent = idx + 1;
			}
		});
	}

	/* ---------- 列表构建 ---------- */
	function buildSongRow(track, index, opts) {
		opts = opts || {};
		var row = document.createElement('div');
		row.className = 'song-item';
		row.setAttribute('data-index', index);
		if (opts.listType) row.setAttribute('data-list', opts.listType);
		if (track.id) row.setAttribute('data-id', track.id);

		var heart = '';
		if (opts.favHeart) {
			var on = opts.listType === 'fav' || isFav(track);
			heart = '<button class="song-fav' + (on ? ' on' : '') + '" data-fav="1">' +
				(on ? '♥' : '♡') + '</button>';
		}

		row.innerHTML =
			'<div class="song-idx">' + (index + 1) + '</div>' +
			(track.cover ? '<div class="song-thumb"><span></span></div>' : '') +
			'<div class="song-body">' +
				'<div class="song-title"></div>' +
				'<div class="song-artist"></div>' +
			'</div>' +
			heart +
			(opts.deletable ? '<button class="song-act">✕</button>' : '');

		row.querySelector('.song-title').textContent = track.title;
		row.querySelector('.song-artist').textContent = track.artist || '';

		// 缩略封面
		if (track.cover) {
			var tb = row.querySelector('.song-thumb');
			var sp = tb.querySelector('span');
			sp.textContent = initialOf(track.title);
			var im = new Image();
			im.onload = function () {
				tb.style.backgroundImage = 'url("' + track.cover + '")';
				tb.style.backgroundSize = 'cover';
				tb.style.backgroundPosition = 'center';
				sp.textContent = '';
			};
			im.src = track.cover;
		}

		return row;
	}

	function renderAllLists() {
		renderPlaylist();
		renderHomeMine();
		renderQueue();
		renderFavs();
		renderFavButton();
	}

	function renderPlaylist() {
		var tracks = player.tracks;
		el.listCount.textContent = tracks.length;
		el.allBadge.textContent = tracks.length;
		el.quickCount.textContent = tracks.length + ' 首歌曲';
		el.listEmpty.classList.toggle('hidden', tracks.length > 0);
		el.list.innerHTML = '';
		tracks.forEach(function (t, i) {
			el.list.appendChild(buildSongRow(t, i, { deletable: true, favHeart: true }));
		});
		markCurrent();
	}

	function renderHomeMine() {
		var tracks = player.tracks.slice(0, 4);
		el.homeMine.innerHTML = '';
		if (!tracks.length) {
			var p = document.createElement('p');
			p.className = 'empty';
			p.textContent = '还没有歌曲，点「添加」试试';
			el.homeMine.appendChild(p);
			return;
		}
		tracks.forEach(function (t, i) {
			el.homeMine.appendChild(buildSongRow(t, i, {}));
		});
		markCurrent();
	}

	function renderQueue() {
		var tracks = player.tracks;
		el.queueCount.textContent = tracks.length;
		el.queueEmpty.classList.toggle('hidden', tracks.length > 0);
		el.queueList.innerHTML = '';
		tracks.forEach(function (t, i) {
			el.queueList.appendChild(buildSongRow(t, i, { deletable: true }));
		});
		markCurrent();
	}

	/* ================= 个性化推荐 ================= */
	var recommendCache = [];
	var recommendLastKey = '';   // 上一次记录的曲目，避免重复计入偏好

	/* 播放历史（记录听过的歌手，用于推荐） */
	var HISTORY_KEY = 'play_history.json';
	var playHistory = [];          // [{artist, title, at}]
	var HISTORY_MAX = 100;

	var PREF_KEY = 'pref_artists.json';
	var prefArtists = {};          // { 歌手名: 权重 }

	function loadHistory() {
		try {
			var raw = localStorage.getItem(HISTORY_KEY);
			playHistory = raw ? JSON.parse(raw) : [];
			if (!Array.isArray(playHistory)) playHistory = [];
		} catch (e) {
			playHistory = [];
		}

		try {
			var raw2 = localStorage.getItem(PREF_KEY);
			prefArtists = raw2 ? JSON.parse(raw2) : {};
			if (!prefArtists || typeof prefArtists !== 'object') prefArtists = {};
		} catch (e) {
			prefArtists = {};
		}
	}

	function saveHistory() {
		try {
			localStorage.setItem(HISTORY_KEY, JSON.stringify(playHistory));
			localStorage.setItem(PREF_KEY, JSON.stringify(prefArtists));
		} catch (e) {}

		// 偏好同步到云端（节流）
		if (global.Cloud && isLoggedIn()) {
			clearTimeout(syncTimer.prefs);
			syncTimer.prefs = setTimeout(function () {
				global.Cloud.savePrefs(prefArtists).catch(function (err) {
					console.warn('偏好同步失败', err);
				});
			}, 1500);
		}
	}

	/* 记录一次播放（权重：播放 +1，收藏 +3） */
	function recordPlay(track, weight) {
		if (!track || !track.artist) return;

		var w = weight || 1;
		// 可能是 "A / B" 多歌手，拆分统计
		var names = String(track.artist).split(/\s*\/\s*/).filter(Boolean);

		names.forEach(function (name) {
			if (!name || name === '未知歌手' || name === '在线音乐' || name === '本地音乐') return;
			prefArtists[name] = (prefArtists[name] || 0) + w;
		});

		playHistory.unshift({
			artist: track.artist,
			title: track.title,
			at: Date.now()
		});
		if (playHistory.length > HISTORY_MAX) {
			playHistory = playHistory.slice(0, HISTORY_MAX);
		}

		saveHistory();

		// 偏好有变化，下次进首页重新推荐
		recommendCache = [];
	}

	/* 取权重最高的 N 个歌手 */
	function topArtists(n) {
		var arr = Object.keys(prefArtists).map(function (name) {
			return { name: name, weight: prefArtists[name] };
		});
		arr.sort(function (a, b) { return b.weight - a.weight; });
		return arr.slice(0, n || 3).map(function (x) { return x.name; });
	}

	/**
	 * 加载个性化推荐
	 * 有偏好歌手 -> 按歌手找歌；没有 -> 热歌榜随机
	 */
	function loadRecommend(force) {
		if (recommendCache.length && !force) {
			renderRecommend(recommendCache);
			return;
		}

		el.recGrid.innerHTML =
			'<div class="rec-skel"></div><div class="rec-skel"></div>' +
			'<div class="rec-skel"></div><div class="rec-skel"></div>';

		var om = global.OnlineMusic;
		if (!om) {
			el.recGrid.innerHTML = '<p class="empty">在线模块未加载</p>';
			return;
		}

		var likes = topArtists(3);

		// 有偏好：按喜欢的歌手搜歌
		if (likes.length) {
			renderRecommendTip('根据你喜欢的 ' + likes.join('、') + ' 推荐');

			// 3 个歌手并行搜索，各取几首
			var tasks = likes.map(function (name) {
				return om.searchByArtist(name, 8).catch(function () { return []; });
			});

			Promise.all(tasks)
				.then(function (groups) {
					var pool = [];
					groups.forEach(function (g) {
						(g || []).forEach(function (s) { pool.push(s); });
					});

					// 不足则补热歌榜
					if (pool.length >= 8) {
						var picked = shufflePick(pool, 8);
						recommendCache = picked;
						renderRecommend(picked);
						return;
					}

					return om.fetchChart('3778678', 24).then(function (chart) {
						var merged = pool.concat(chart || []);
						var picked2 = shufflePick(merged, 8);
						recommendCache = picked2;
						renderRecommend(picked2);
					});
				})
				.catch(function (err) {
					console.warn('个性化推荐失败，回退热榜', err);
					fallbackChart();
				});
			return;
		}

		// 没有偏好：热歌榜随机，并提示去收藏建立偏好
		renderRecommendTip('听几首歌、收藏几张专辑，推荐会更懂你');
		fallbackChart();

		function fallbackChart() {
			om.fetchChart('3778678', 24)
				.then(function (list) {
					var picked = shufflePick(list, 8);
					recommendCache = picked;
					renderRecommend(picked);
				})
				.catch(function (err) {
					console.warn('推荐加载失败', err);
					el.recGrid.innerHTML = '<p class="empty">推荐加载失败，点右上「换一批」重试</p>';
				});
		}
	}

	/* 从数组里随机取 n 个（去重） */
	function shufflePick(list, n) {
		var pool = (list || []).slice();
		var out = [];
		while (out.length < n && pool.length) {
			out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
		}
		return out;
	}

	function renderRecommendTip(text) {
		if (!el.recTip) return;
		el.recTip.textContent = text || '';
		el.recTip.classList.toggle('hidden', !text);
	}

	var TONES = [
		'linear-gradient(140deg,#6f7cff,#a17dff)',
		'linear-gradient(140deg,#4fd8c4,#3d8bff)',
		'linear-gradient(140deg,#ff8a9b,#b06bff)',
		'linear-gradient(140deg,#ffb75e,#ed8f03)',
		'linear-gradient(140deg,#5ee7a0,#2bb673)',
		'linear-gradient(140deg,#7f9bff,#4a5fd6)',
		'linear-gradient(140deg,#ff7eb3,#ff758c)',
		'linear-gradient(140deg,#8fd3ff,#4a90e2)'
	];

	function renderRecommend(list) {
		el.recGrid.innerHTML = '';
		if (!list.length) {
			el.recGrid.innerHTML = '<p class="empty">暂无推荐</p>';
			return;
		}

		list.forEach(function (song, i) {
			var card = document.createElement('button');
			card.className = 'rec-card';
			card.innerHTML =
				'<div class="rec-thumb"><span></span>' +
					'<div class="rec-play"><svg viewBox="0 0 24 24" width="14" height="14"><path d="M8 5v14l11-7z" fill="#fff"/></svg></div>' +
				'</div>' +
				'<div class="rec-body">' +
					'<div class="rec-title"></div>' +
					'<div class="rec-artist"></div>' +
				'</div>';

			var thumb = card.querySelector('.rec-thumb');
			thumb.style.background = TONES[i % TONES.length];
			card.querySelector('.rec-thumb span').textContent = initialOf(song.title);
			card.querySelector('.rec-title').textContent = song.title;
			card.querySelector('.rec-artist').textContent = song.artist || '';

			// 有封面图就铺上去
			if (song.cover) {
				var pic = new Image();
				pic.onload = function () {
					thumb.style.backgroundImage = 'url("' + song.cover + '")';
					thumb.style.backgroundSize = 'cover';
					thumb.style.backgroundPosition = 'center';
					card.querySelector('.rec-thumb span').textContent = '';
				};
				pic.src = song.cover;
			}

			card.addEventListener('click', function () {
				player.addTracks([trackPayload(song)]);
				var idx = -1;
				player.tracks.forEach(function (t, k) {
					if (t.url === song.url) idx = k;
				});
				if (idx >= 0) player.play(idx);
				history = [currentView];
				switchView('player');
			});

			el.recGrid.appendChild(card);
		});
	}

	/* ================= 搜索 / 发现 ================= */
	var online = {
		source: 'netease',
		chartId: '3778678',
		loading: false,
		results: []
	};

	var SOURCE_NAME = { netease: '网易云', inmp3: 'IN音乐' };
	var HOT_WORDS = ['周杰伦', '林俊杰', '晴天', '夜曲', '陈奕迅', '抖音热歌', '经典老歌', '粤语'];

	var searchInited = false;

	// 榜单固定用网易云（IN音乐的榜单常加载失败，只用于搜索）
	function sourceCharts() {
		if (!global.OnlineMusic) return [];
		return global.OnlineMusic.CHARTS;
	}

	function ensureSearchInit() {
		if (searchInited) return;
		searchInited = true;
		buildChips();
		renderHotWords();
		loadChart(online.chartId);
		loadPlaylists();
	}

	/* ================= 精选歌单 ================= */
	var plCache = [];
	var plLoading = false;
	var currentPlaylist = null;   // {id, name} 正在浏览的歌单

	function loadPlaylists(force) {
		if (!global.OnlineMusic) return;
		if (plCache.length && !force) {
			renderPlaylists(plCache);
			return;
		}
		if (plLoading) return;

		plLoading = true;
		el.plScroll.innerHTML =
			'<div class="pl-skel"></div><div class="pl-skel"></div><div class="pl-skel"></div>';

		global.OnlineMusic.fetchPlaylists(12)
			.then(function (list) {
				// 每次「换一批」打乱顺序
				if (force) {
					for (var i = list.length - 1; i > 0; i--) {
						var j = Math.floor(Math.random() * (i + 1));
						var tmp = list[i];
						list[i] = list[j];
						list[j] = tmp;
					}
				}
				plCache = list;
				renderPlaylists(list);
			})
			.catch(function (err) {
				console.warn('歌单加载失败', err);
				el.plScroll.innerHTML = '<p class="empty" style="padding:14px 0">歌单加载失败</p>';
			})
			.then(function () { plLoading = false; });
	}

	var PL_TONES = [
		'linear-gradient(140deg,#6f7cff,#a17dff)',
		'linear-gradient(140deg,#4fd8c4,#3d8bff)',
		'linear-gradient(140deg,#ff8a9b,#b06bff)',
		'linear-gradient(140deg,#ffb75e,#ed8f03)',
		'linear-gradient(140deg,#5ee7a0,#2bb673)',
		'linear-gradient(140deg,#8fd3ff,#4a90e2)'
	];

	function renderPlaylists(list) {
		el.plScroll.innerHTML = '';
		if (!list || !list.length) {
			el.plScroll.innerHTML = '<p class="empty" style="padding:14px 0">暂无歌单</p>';
			return;
		}

		list.forEach(function (pl, i) {
			var card = document.createElement('button');
			card.className = 'pl-card';
			card.innerHTML =
				'<div class="pl-cover">' +
					'<span></span>' +
					'<span class="pl-count"></span>' +
				'</div>' +
				'<div class="pl-name"></div>';

			var cover = card.querySelector('.pl-cover');
			cover.style.background = PL_TONES[i % PL_TONES.length];
			card.querySelector('.pl-cover span').textContent = initialOf(pl.name);

			if (pl.cover) {
				cover.style.backgroundImage = 'url("' + pl.cover + '")';
			}
			card.querySelector('.pl-count').textContent = pl.tag || '';

			card.querySelector('.pl-name').textContent = pl.name;

			card.addEventListener('click', function () {
				openPlaylist(pl);
			});

			el.plScroll.appendChild(card);
		});
	}

	function openPlaylist(pl) {
		if (online.loading) return;

		currentPlaylist = { id: pl.id, name: pl.name };
		el.plCurrent.classList.remove('hidden');
		el.plCurrentName.textContent = pl.name;

		el.hotWords.innerHTML = '';
		el.searchInput.value = '';
		el.searchClear.classList.add('hidden');
		Array.prototype.forEach.call(el.chartChips.children, function (n) {
			n.classList.remove('active');
		});

		if (!global.OnlineMusic) { setStatus('在线模块未加载', true); return; }

		online.loading = true;
		setStatus('正在加载歌单「' + pl.name + '」…');
		el.searchList.innerHTML = '';

		global.OnlineMusic.fetchPlaylistSongs(pl.id, 30)
			.then(function (list) {
				renderSearchResults(list);
				if (!list.length) {
					setStatus('这个歌单里暂时没有可直接播放的歌，换一个试试', true);
				}
			})
			.catch(function (err) {
				console.warn(err);
				setStatus('歌单加载失败：' + (err.message || '网络异常'), true);
			})
			.then(function () { online.loading = false; });
	}

	function backToPlaylists() {
		currentPlaylist = null;
		el.plCurrent.classList.add('hidden');
		el.searchList.innerHTML = '';
		setStatus('');
		renderHotWords();
		buildChips();
		loadPlaylists(false);
	}

	function clearPlaylistState() {
		if (!currentPlaylist) return;
		currentPlaylist = null;
		el.plCurrent.classList.add('hidden');
	}

	/* 搜索结果出现时隐藏「排行榜 + 精选歌单」，避免混在一起；
	   清空搜索 / 返回时再显示回来 */
	function setDiscoverVisible(show) {
		el.discoverZone.classList.toggle('hidden', !show);
	}

	function switchSource(src) {
		if (online.source === src) return;

		online.source = src;

		Array.prototype.forEach.call(el.sourceTabs.children, function (n) {
			n.classList.toggle('active', n.getAttribute('data-source') === src);
		});

		// 音源只影响搜索：清空上次结果，提示用户重新搜
		el.searchInput.value = '';
		el.searchClear.classList.add('hidden');
		el.searchList.innerHTML = '';
		clearPlaylistState();
		setDiscoverVisible(true);
		setStatus('搜索音源已切换为' + (SOURCE_NAME[src] || src));
		renderHotWords();
	}

	function buildChips() {
		el.chartChips.innerHTML = '';
		sourceCharts().forEach(function (c) {
			var b = document.createElement('button');
			b.className = 'chip' + (c.id === online.chartId ? ' active' : '');
			b.textContent = c.name;
			b.addEventListener('click', function () {
				if (online.loading) return;
				online.chartId = c.id;
				clearPlaylistState();
				Array.prototype.forEach.call(el.chartChips.children, function (n) {
					n.classList.toggle('active', n === b);
				});
				el.searchInput.value = '';
				el.searchClear.classList.add('hidden');
				setDiscoverVisible(false);
				loadChart(c.id);
			});			el.chartChips.appendChild(b);
		});
	}

	function renderHotWords() {
		el.hotWords.innerHTML = '';
		HOT_WORDS.forEach(function (w) {
			var b = document.createElement('button');
			b.className = 'hot-word';
			b.textContent = w;
			b.addEventListener('click', function () {
				el.searchInput.value = w;
				el.searchClear.classList.remove('hidden');
				doSearch();
			});
			el.hotWords.appendChild(b);
		});
	}

	function setStatus(text, isError) {
		el.onlineStatus.textContent = text || '';
		el.onlineStatus.classList.toggle('error', !!isError);
	}

	function loadChart(chartId) {
		if (!global.OnlineMusic) { setStatus('在线模块未加载', true); return; }

		online.loading = true;
		el.hotWords.innerHTML = '';
		setStatus('正在从' + (SOURCE_NAME[online.source] || '网络') + '获取音乐…');
		el.searchList.innerHTML = '';

		var task = online.source === 'inmp3'
			? global.OnlineMusic.fetchInmp3Chart(chartId, 15)
			: global.OnlineMusic.fetchChart(chartId, 30);

		task.then(renderSearchResults)
			.catch(function (err) {
				console.warn(err);
				setStatus('获取失败：' + netErrText(err) + '，换个榜单或音源试试', true);
			})
			.then(function () { online.loading = false; });
	}

	/* 把网络错误翻译成人话，方便定位 */
	function netErrText(err) {
		var msg = String((err && err.message) || err || '网络异常');

		if (/failed to fetch|NetworkError|Load failed/i.test(msg)) {
			return '网络请求被拦截（可能没走原生网络）';
		}
		if (/webcat\.network 不可用/.test(msg)) {
			return '原生网络未就绪，请稍后重试';
		}
		if (/响应为空/.test(msg)) {
			return '服务器没有返回内容';
		}
		if (/不是 JSON/.test(msg)) {
			return '服务器返回了非预期内容';
		}
		if (/timeout|超时/i.test(msg)) {
			return '请求超时，请检查网络';
		}
		return msg;
	}

	function doSearch() {
		var kw = (el.searchInput.value || '').trim();
		if (!kw) { toast('请输入歌曲名或歌手'); return; }
		if (!global.OnlineMusic) { setStatus('在线模块未加载', true); return; }
		if (online.loading) return;

		online.loading = true;
		el.hotWords.innerHTML = '';
		setStatus('正在' + (SOURCE_NAME[online.source] || '') + '搜索「' + kw + '」…');
		el.searchList.innerHTML = '';
		clearPlaylistState();
		setDiscoverVisible(false);
		Array.prototype.forEach.call(el.chartChips.children, function (n) {
			n.classList.remove('active');
		});

		var task = online.source === 'inmp3'
			? global.OnlineMusic.searchInmp3(kw, 15)
			: global.OnlineMusic.search(kw, 25);

		task.then(function (list) {
			renderSearchResults(list);
			if (!list.length) {
				setStatus('没找到能直接播放的结果，换个关键词或音源试试', true);
				renderHotWords();
				setDiscoverVisible(true);   // 没结果就把榜单还回来
			}
		})
			.catch(function (err) {
				console.warn(err);
				setStatus('搜索失败：' + netErrText(err), true);
				renderHotWords();
				setDiscoverVisible(true);
			})
			.then(function () { online.loading = false; });
	}

	function renderSearchResults(list) {
		online.results = list || [];
		el.searchList.innerHTML = '';

		if (!online.results.length) {
			if (!el.onlineStatus.textContent) setStatus('这里暂时没有可直接播放的歌');
			return;
		}

		setStatus('共 ' + online.results.length + ' 首，点击即可播放');

		online.results.forEach(function (song, i) {
			el.searchList.appendChild(buildSongRow(
				{ title: song.title, artist: song.artist, cover: song.cover || '' },
				i,
				{ listType: 'search' }
			));
		});
	}

	/* ================= 本地选歌 ================= */
	function pickLocalMusic() {
		var wc = player.webcat;

		if (!wc || !wc.media || !wc.media.pickFile) {
			fallbackFileInput();
			return;
		}

		var tryBase64 = function () {
			return wc.media.pickFile({ mime: 'audio/*', format: 'base64', maxBytes: 20 * 1024 * 1024 })
				.then(function (r) {
					if (!r || !r.base64) return r;
					return {
						name: r.name,
						url: 'data:' + (r.mime || 'audio/mpeg') + ';base64,' + r.base64
					};
				});
		};

		wc.media.pickFile({ mime: 'audio/*', format: 'uri' })
			.then(function (r) {
				if (!r) return null;
				var uri = r.uri || r.path || '';
				return uri ? r : tryBase64();
			})
			.then(function (r) {
				if (!r) return;
				var uri = r.uri || r.path || r.url || '';
				if (!uri) { toast('没有拿到可播放的文件地址'); return; }
				addLocalOne(r, uri);
			})
			.catch(function (err) {
				var msg = String((err && err.message) || err || '');
				if (/cancel|取消/i.test(msg)) return;
				console.warn('pickFile 失败', err);
				tryBase64()
					.then(function (r) {
						if (r && r.url) addLocalOne(r, r.url);
						else fallbackFileInput();
					})
					.catch(function () { fallbackFileInput(); });
			});
	}

	function addLocalOne(info, uri) {
		var parsed = parseName(info.name || '');
		var item = {
			title: parsed.title,
			artist: parsed.artist || '本地音乐'
		};

		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(uri)) {
			item.url = uri;
		} else {
			item.path = uri;
			item.source = uri.charAt(0) === '/' ? 'root' : 'fs';
		}

		var n = player.addTracks([item]);
		if (n) toast('已添加：' + item.title);
	}

	function fallbackFileInput() {
		var input = document.createElement('input');
		input.type = 'file';
		input.accept = 'audio/*';
		input.multiple = true;
		input.style.display = 'none';
		document.body.appendChild(input);

		input.addEventListener('change', function () {
			var files = Array.prototype.slice.call(input.files || []);
			if (!files.length) { input.remove(); return; }
			var list = files.map(function (f) {
				var parsed = parseName(f.name);
				return {
					title: parsed.title,
					artist: parsed.artist || '本地音乐',
					url: URL.createObjectURL(f)
				};
			});
			player.addTracks(list);
			toast('已添加 ' + list.length + ' 首');
			input.remove();
		});

		input.click();
	}

	/* ================= 在线链接 ================= */
	function addUrlTrack() {
		var url = (el.urlInput.value || '').trim();
		if (!url) { toast('请输入音频地址'); return; }
		if (!/^https?:\/\//i.test(url)) { toast('地址需以 http:// 或 https:// 开头'); return; }

		var title = (el.urlTitle.value || '').trim() || nameFromUrl(url);
		var n = player.addTracks([{ title: title, artist: '在线音乐', url: url }]);
		closeSheet(el.urlMask);
		if (n) toast('已添加：' + title);
	}

	function pasteFromClipboard() {
		var wc = player.webcat;

		if (wc && wc.clipboard && wc.clipboard.read) {
			Promise.resolve()
				.then(function () { return wc.clipboard.read(); })
				.then(function (r) {
					handlePasted((r && (r.text || r.content)) || '');
				})
				.catch(navigatorClipboard);
			return;
		}
		navigatorClipboard();
	}

	function navigatorClipboard() {
		if (navigator.clipboard && navigator.clipboard.readText) {
			navigator.clipboard.readText()
				.then(handlePasted)
				.catch(function () { toast('无法读取剪切板'); });
		} else {
			toast('当前环境不支持读剪切板');
		}
	}

	function handlePasted(text) {
		text = (text || '').trim();
		if (!text) { toast('剪切板是空的'); return; }
		var m = text.match(/https?:\/\/[^\s"'<>]+/);
		if (!m) { toast('剪切板里没有可用的音频链接'); return; }
		var url = m[0];
		var title = nameFromUrl(url);
		var n = player.addTracks([{ title: title, artist: '在线音乐', url: url }]);
		if (n) toast('已添加：' + title);
	}

	/* ================= 工具 ================= */
	function parseName(name) {
		if (!name) return { title: '未知歌曲', artist: '' };
		var base = String(name).replace(/\.[a-z0-9]{2,5}$/i, '').replace(/_/g, ' ').trim();
		var parts = base.split(/\s*-\s*/);
		if (parts.length >= 2) return { title: parts[1].trim(), artist: parts[0].trim() };
		return { title: base || '未知歌曲', artist: '' };
	}

	function nameFromUrl(url) {
		try {
			var clean = url.split('?')[0].split('#')[0];
			var seg = clean.substring(clean.lastIndexOf('/') + 1);
			if (!seg) return '在线音乐';
			try { seg = decodeURIComponent(seg); } catch (e) {}
			return parseName(seg).title;
		} catch (e) {
			return '在线音乐';
		}
	}

	/* ================= 弹层 / Toast ================= */
	function openQueue() {
		renderQueue();
		openSheet(el.queueMask);
	}

	function openSheet(node) { node.classList.remove('hidden'); }
	function closeSheet(node) { node.classList.add('hidden'); }

	function toast(msg) {
		if (!msg) return;
		el.toast.textContent = msg;
		el.toast.classList.add('show');
		clearTimeout(toastTimer);
		toastTimer = setTimeout(function () {
			el.toast.classList.remove('show');
		}, 1800);
	}

	// 调试入口
	global.MusicApp = {
		get player() { return player; },
		toast: toast,
		switchView: switchView
	};

})(window);
