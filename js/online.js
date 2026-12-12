/*!
 * Online —— 在线音乐自动获取（网易云公开接口，无需登录 / API Key）
 * 1) 榜单/歌单信息： music.163.com/api/playlist/detail
 * 2) 歌曲播放直链： music.163.com/api/song/enhance/player/url
 */
(function (global) {
	'use strict';

	var HOST = 'https://music.163.com';

	// 常用榜单
	var CHARTS = [
		{ id: '3778678', name: '热歌榜' },
		{ id: '3779629', name: '新歌榜' },
		{ id: '19723756', name: '飙升榜' },
		{ id: '2884035', name: '原创榜' },
		{ id: '3779627', name: '经典老歌' }
	];

	// 兜底歌单（接口取不到时用）
	var FALLBACK_PLAYLISTS = [
		{ id: '705123491', name: '一字歌名', tag: '精选' },
		{ id: '3136952023', name: '私人雷达', tag: '推荐' }
	];

	/* ---------- 网络请求：统一走 webcat.network ---------- */

	/* 诊断信息（便于定位问题） */
	var NET_DEBUG = {
		lastError: '',
		lastUrl: '',
		webcatReady: false
	};
	global.__NET_DEBUG__ = NET_DEBUG;

	/* 等待 webcat 注入完成 */
	function waitWebcat(waitMs) {
		return new Promise(function (resolve) {
			if (global.webcat && global.webcat.network) {
				NET_DEBUG.webcatReady = true;
				return resolve(global.webcat);
			}

			var waited = 0;
			var step = 50;
			var limit = waitMs || 5000;
			var timer = setInterval(function () {
				if (global.webcat && global.webcat.network) {
					clearInterval(timer);
					NET_DEBUG.webcatReady = true;
					resolve(global.webcat);
					return;
				}
				waited += step;
				if (waited >= limit) {
					clearInterval(timer);
					NET_DEBUG.webcatReady = !!(global.webcat && global.webcat.network);
					NET_DEBUG.lastError = 'webcat 未就绪（等待 ' + limit + 'ms 超时）';
					resolve(null);   // 明确返回 null，不再假装成功
				}
			}, step);
		});
	}

	/* 统一请求入口：只在 webcat 可用时发请求，失败抛出真实原因 */
	function httpGet(url, extraHeaders) {
		NET_DEBUG.lastUrl = url;

		return waitWebcat().then(function (wc) {
			if (!wc || !wc.network || !wc.network.request) {
				var msg = 'webcat.network 不可用，无法发起请求';
				NET_DEBUG.lastError = msg;
				throw new Error(msg);
			}

			var headers = { Referer: HOST + '/' };
			if (extraHeaders) {
				Object.keys(extraHeaders).forEach(function (k) {
					headers[k] = extraHeaders[k];
				});
			}

			return Promise.resolve()
				.then(function () {
					return wc.network.request({ method: 'GET', url: url, headers: headers });
				})
				.then(function (r) {
					// 原生返回 {ok:false, error} 时，把真实错误抛出来
					if (r && r.ok === false) {
						throw new Error(r.error || '网络请求失败');
					}
					var body = r && (r.body !== undefined ? r.body : r.data);
					if (body === undefined || body === null) {
						throw new Error('响应为空');
					}
					if (typeof body === 'string' && body.indexOf('base64:') === 0) {
						throw new Error('响应格式异常');
					}
					return body;
				})
				.catch(function (err) {
					NET_DEBUG.lastError = String((err && err.message) || err);
					throw err;
				});
		});
	}

	function requestJSON(url) {
		return httpGet(url).then(function (body) {
			if (typeof body === 'string') {
				try {
					return JSON.parse(body);
				} catch (e) {
					NET_DEBUG.lastError = '返回内容不是 JSON';
					throw new Error('返回内容不是 JSON');
				}
			}
			return body;
		});
	}

	/* ---------- 解析歌单 ---------- */
	function parseChart(json) {
		var result = json && (json.result || json.playlist);
		if (!result || !Array.isArray(result.tracks)) {
			throw new Error('歌单数据格式不对');
		}

		return result.tracks.map(function (t) {
			var artists = (t.artists || t.ar || []).map(function (a) {
				return a.name;
			}).join(' / ');
			// 封面：优先专辑图，退到歌手图
			var cover = (t.album && (t.album.picUrl || t.album.blurPicUrl)) ||
				((t.artists || t.ar || [])[0] || {}).picUrl || '';
			return {
				id: String(t.id),
				title: t.name,
				artist: artists || '未知歌手',
				album: (t.album && t.album.name) || '',
				cover: cover ? String(cover).replace(/^http:/, 'https:') : '',
				duration: t.duration || 0
			};
		});
	}

	/* ---------- 批量取音频地址 ---------- */
	function fetchUrls(ids) {
		if (!ids.length) return Promise.resolve([]);

		var url = HOST + '/api/song/enhance/player/url?ids=' +
			encodeURIComponent(JSON.stringify(ids)) + '&br=128000';

		return requestJSON(url).then(function (json) {
			if (!json || !Array.isArray(json.data)) throw new Error('取播放地址失败');
			return json.data.map(function (d) {
				var u = d.url || '';
				// 网易云直链是 http://，而安卓 9+ 默认禁止明文 HTTP，
				// 必须转成 https 才能播（同一 CDN 支持 https）。
				if (u) u = u.replace(/^http:\/\//i, 'https://');
				return {
					id: String(d.id),
					url: u,
					duration: d.time || 0
				};
			});
		});
	}

	/* ---------- 批量补封面 + 时长 ----------
	 * 搜索接口只返回 album.picId，没有 picUrl；
	 * song/detail 才带完整 picUrl，这里按 id 批量补齐。
	 * 顺带取准确时长（锁屏进度条需要）。 */
	function fetchCovers(ids) {
		if (!ids || !ids.length) return Promise.resolve({});

		var url = HOST + '/api/song/detail?ids=' + encodeURIComponent(JSON.stringify(ids));

		return requestJSON(url).then(function (json) {
			var songs = (json && json.songs) || [];
			var map = {};
			songs.forEach(function (s) {
				var al = s.album || s.al || {};
				var pic = al.picUrl || al.blurPicUrl || '';
				map[String(s.id)] = {
					cover: pic ? String(pic).replace(/^http:/, 'https:') : '',
					album: al.name || '',
					duration: s.duration || 0
				};
			});
			return map;
		}).catch(function () {
			return {};
		});
	}

	/* ---------- 对外 API ---------- */
	var Online = {
		CHARTS: CHARTS,
		FALLBACK_PLAYLISTS: FALLBACK_PLAYLISTS,

		/**
		 * 拉取官方推荐歌单列表（不含歌曲，仅元信息）
		 * @param {number} limit 数量
		 */
		fetchPlaylists: function (limit) {
			limit = limit || 12;
			var url = HOST + '/api/personalized/playlist?limit=' + limit;
			return requestJSON(url)
				.then(function (json) {
					var arr = (json && json.result) || [];
					if (!arr.length) return FALLBACK_PLAYLISTS.slice();
					return arr.map(function (p) {
						return {
							id: String(p.id),
							name: p.name,
							tag: p.trackCount ? (p.trackCount + ' 首') : '',
							cover: p.picUrl || '',
							playCount: p.playCount || 0
						};
					});
				})
				.catch(function () {
					return FALLBACK_PLAYLISTS.slice();
				});
		},

		/**
		 * 拉取指定歌单的可播放歌曲
		 * @param {string} playlistId 歌单 id
		 * @param {number} limit      最多取几首
		 */
		fetchPlaylistSongs: function (playlistId, limit) {
			return Online.fetchChart(playlistId, limit || 30);
		},

		/**
		 * 拉取榜单，返回带直链的曲目列表
		 * @param {string} chartId 榜单 / 歌单 id
		 * @param {number} limit   最多取几首
		 */
		fetchChart: function (chartId, limit) {
			limit = limit || 30;
			var url = HOST + '/api/playlist/detail?id=' + encodeURIComponent(chartId);

			return requestJSON(url)
				.then(function (json) {
					var list = parseChart(json).slice(0, limit);
					if (!list.length) return [];

					// 分批取直链（一次 20 个 id 比较稳）
					var chunks = [];
					for (var i = 0; i < list.length; i += 20) {
						chunks.push(list.slice(i, i + 20));
					}

					return chunks.reduce(function (chain, part) {
						return chain.then(function (acc) {
							var partIds = part.map(function (x) { return x.id; });
							// 直链 + 封面兜底（歌单里个别歌可能没带 picUrl）
							return Promise.all([
								fetchUrls(partIds).catch(function () { return []; }),
								fetchCovers(partIds)
							])
								.then(function (res) {
									var urls = res[0] || [];
									var metas = res[1] || {};

									var map = {};
									urls.forEach(function (u) {
										if (u && u.url) map[u.id] = u;
									});
									part.forEach(function (song) {
										var hit = map[song.id];
										if (!hit) return;   // 版权歌没有直链，跳过
										var meta = metas[song.id] || {};
										acc.push({
											id: song.id,
											title: song.title,
											artist: song.artist,
											album: song.album || meta.album || '',
											cover: song.cover || meta.cover || '',
											url: hit.url.replace(/^http:/, 'https:'),
											duration: song.duration || meta.duration || hit.duration || 0
										});
									});
									return acc;
								});
						});
					}, Promise.resolve([]));
				});
		},

		/** 搜索歌曲（取直链） */
		search: function (keyword, limit) {
			limit = limit || 20;
			var url = HOST + '/api/search/get/web?s=' + encodeURIComponent(keyword) +
				'&type=1&offset=0&limit=' + limit;

			return requestJSON(url).then(function (json) {
				var songs = (json && json.result && json.result.songs) || [];
				var list = songs.map(function (t) {
					var al = t.album || t.al || {};
					var cover = al.picUrl || al.blurPicUrl || '';
					return {
						id: String(t.id),
						title: t.name,
						artist: (t.artists || t.ar || []).map(function (a) { return a.name; }).join(' / ') || '未知歌手',
						cover: cover ? String(cover).replace(/^http:/, 'https:') : '',
						duration: t.duration || 0
					};
				});
				if (!list.length) return [];

				var ids = list.map(function (x) { return x.id; });

				// 并行：取直链 + 补封面（搜索接口不带 picUrl）
				return Promise.all([
					fetchUrls(ids),
					fetchCovers(ids)
				]).then(function (res) {
					var urls = res[0] || [];
					var metas = res[1] || {};

					var map = {};
					urls.forEach(function (u) { if (u && u.url) map[u.id] = u; });

					var out = [];
					list.forEach(function (s) {
						var hit = map[s.id];
						if (!hit) return;
						var meta = metas[s.id] || {};
						out.push({
							id: s.id,
							title: s.title,
							artist: s.artist,
							album: meta.album || '',
							cover: meta.cover || s.cover || '',
							url: hit.url.replace(/^http:/, 'https:'),
							// 时长优先级：详情接口 > 直链接口 > 搜索接口
							duration: meta.duration || hit.duration || s.duration || 0
						});
					});
					return out;
				});
			});
		},

		/**
		 * 校验 songId 是否真的对应这首歌（防止同名歌曲串味）
		 * @param {string} songId 平台歌曲 id
		 * @param {string} title  期望的歌名
		 */
		verifySongId: function (songId, title) {
			if (!songId || !title) return Promise.resolve(false);

			var url = HOST + '/api/song/detail?ids=' + encodeURIComponent(JSON.stringify([String(songId)]));

			return requestJSON(url).then(function (json) {
				var songs = (json && json.songs) || [];
				if (!songs.length) return false;

				var real = String(songs[0].name || '');
				var want = String(title || '');

				// 归一化：去空格、括号内容、大小写，再做包含比对
				var norm = function (s) {
					return s.toLowerCase()
						.replace(/[\s\-_·]/g, '')
						.replace(/[（(\[【].*?[）)\]】]/g, '');
				};
				var a = norm(real);
				var b = norm(want);
				if (!a || !b) return false;

				// 完全相等，或互相包含（应对「(Live)」「feat.」等后缀差异）
				return a === b || a.indexOf(b) >= 0 || b.indexOf(a) >= 0;
			}).catch(function () {
				return false;
			});
		},

		/**
		 * 按歌手名搜索歌曲（个性化推荐用）
		 * @param {string} artist 歌手名
		 * @param {number} limit  数量
		 */
		searchByArtist: function (artist, limit) {
			limit = limit || 10;
			var kw = artist;
			var url = HOST + '/api/search/get/web?s=' + encodeURIComponent(kw) +
				'&type=1&offset=0&limit=' + limit;

			return requestJSON(url).then(function (json) {
				var songs = (json && json.result && json.result.songs) || [];
				var list = songs.map(function (t) {
					var al = t.album || t.al || {};
					var cover = al.picUrl || al.blurPicUrl || '';
					var artists = (t.artists || t.ar || []).map(function (a) { return a.name; }).join(' / ');
					return {
						id: String(t.id),
						title: t.name,
						artist: artists || '未知歌手',
						album: al.name || '',
						cover: cover ? String(cover).replace(/^http:/, 'https:') : '',
						duration: t.duration || 0
					};
				});
				if (!list.length) return [];

				var ids = list.map(function (x) { return x.id; });
				return Promise.all([
					fetchUrls(ids),
					fetchCovers(ids)
				]).then(function (res) {
					var urls = res[0] || [];
					var metas = res[1] || {};
					var map = {};
					urls.forEach(function (u) { if (u && u.url) map[u.id] = u; });

					var out = [];
					list.forEach(function (s) {
						var hit = map[s.id];
						if (!hit) return;
						var meta = metas[s.id] || {};
						out.push({
							id: s.id,
							title: s.title,
							artist: s.artist,
							album: meta.album || s.album || '',
							cover: meta.cover || s.cover || '',
							url: hit.url.replace(/^http:/, 'https:'),
							duration: meta.duration || hit.duration || s.duration || 0
						});
					});
					return out;
				});
			}).catch(function () {
				return [];
			});
		},

		/**
		 * 按歌名+歌手查找平台歌曲 id（用于旧数据补全）
		 */
		findSongId: function (title, artist) {
			if (!title) return Promise.resolve('');
			var kw = [title, artist].filter(Boolean).join(' ');
			var url = HOST + '/api/search/get/web?s=' + encodeURIComponent(kw) +
				'&type=1&offset=0&limit=1';
			return requestJSON(url).then(function (json) {
				var songs = (json && json.result && json.result.songs) || [];
				return songs.length ? String(songs[0].id) : '';
			}).catch(function () { return ''; });
		},

		/**
		 * 刷新单曲直链（直链有时效，过期后需重新获取）
		 * @param {string} songId 平台歌曲 id
		 */
		refreshUrl: function (songId) {
			if (!songId) return Promise.resolve('');
			return fetchUrls([String(songId)]).then(function (arr) {
				var hit = arr && arr[0];
				if (!hit || !hit.url) return '';
				return hit.url.replace(/^http:/, 'https:');
			}).catch(function () {
				return '';
			});
		},

		/**
		 * 从 IN音乐（inmp3）歌曲页直接取歌词
		 * 页面里 <div id="content-lrc"> 就是 LRC 文本
		 * @param {string} rid IN音乐歌曲 id
		 */
		fetchInmp3Lyric: function (rid) {
			if (!rid) return Promise.resolve(null);
			return fetchText(INMP3 + '/song/' + rid + '/').then(function (html) {
				var m = html.match(/<div[^>]*id="content-lrc"[^>]*>([\s\S]*?)<\/div>/);
				if (!m) return null;

				// 页面里用 <br /> 分行，需要还原成换行
				var raw = m[1]
					.replace(/<br\s*\/?>/gi, '\n')
					.replace(/<[^>]+>/g, '');

				var lrc = decodeEntities(raw);
				if (!lrc || !lrc.trim()) return null;
				return { lrc: lrc, tlyric: '' };
			}).catch(function () {
				return null;
			});
		},

		/**
		 * 获取歌词（LRC 文本）
		 * @param {string} songId  歌曲 id
		 * @param {string} title   歌名（无 id 时用于搜索兜底）
		 * @param {string} artist  歌手
		 * @param {string} source  曲目来源：'netease' | 'inmp3'
		 * @param {string} rid     IN音乐歌曲 id
		 */
		fetchLyric: function (songId, title, artist, source, rid) {
			var parse = function (json) {
				if (!json) return null;
				var lrc = (json.lrc && json.lrc.lyric) || '';
				if (!lrc.trim()) {
					// 再试纯歌词 / 无时间轴
					lrc = (json.klyric && json.klyric.lyric) || '';
				}
				if (!lrc.trim()) return null;
				return {
					lrc: lrc,
					tlyric: (json.tlyric && json.tlyric.lyric) || ''
				};
			};

			var byId = function () {
				var url = HOST + '/api/song/lyric?id=' + encodeURIComponent(songId) +
					'&lv=-1&kv=-1&tv=-1';
				return requestJSON(url).then(parse);
			};

			// 没有 id：先搜歌拿 id，再取词
			var bySearch = function () {
				var kw = [title, artist].filter(Boolean).join(' ');
				var url = HOST + '/api/search/get/web?s=' + encodeURIComponent(kw) +
					'&type=1&offset=0&limit=1';
				return requestJSON(url).then(function (json) {
					var songs = (json && json.result && json.result.songs) || [];
					if (!songs.length) return null;
					return requestJSON(
						HOST + '/api/song/lyric?id=' + songs[0].id + '&lv=-1&kv=-1&tv=-1'
					).then(parse);
				});
			};

			// IN音乐的曲目：优先用站点自带歌词
			if (source === 'inmp3' && rid) {
				return Online.fetchInmp3Lyric(rid).then(function (res) {
					if (res) return res;
					// 站点没有歌词 -> 退回网易云搜索
					return bySearch();
				});
			}

			if (songId) {
				// 网易云 id 可能搜不到（如 IN音乐的歌被补了 songId）
				return byId().then(function (res) {
					return res || bySearch();
				}).catch(function () { return bySearch(); });
			}
			return bySearch();
		}
	};

	/* ==================== IN音乐网（inmp3.com） ==================== */
	/*
	 * 该站页面为服务端渲染的 HTML，音频地址以 base64 编码藏在歌曲页脚本里：
	 *   const encodedUrl = "aHR0cHM6Ly9rdy1lci5rdXdvLmNuLy4uLm1wMw==";
	 * 解码后即酷我真实 mp3 直链，可直接播放。
	 */

	var INMP3 = 'https://inmp3.com';

	var IN_CHARTS = [
		{ id: 'rege', name: 'IN热歌' },
		{ id: 'xinge', name: 'IN新歌' },
		{ id: 'biaosheng', name: 'IN飙升' },
		{ id: 'yueyu', name: '粤语' },
		{ id: 'jdhj', name: '经典老歌' }
	];

	function fetchText(url) {
		return httpGet(url, { Referer: INMP3 + '/' }).then(function (body) {
			if (typeof body === 'string') return body;
			if (body && typeof body === 'object') return JSON.stringify(body);
			throw new Error('响应为空');
		});
	}

	/** 从榜单/搜索页 HTML 里抽出歌曲条目（兼容换行缩进） */
	function parseInmp3List(html) {
		var out = [];
		var seen = {};
		var re = /data-rid="(\d+)"[\s\S]{0,600}?class="result-title"[^>]*>([\s\S]*?)<\/div>[\s\S]{0,300}?class="result-artist"[^>]*>([\s\S]*?)<\/div>/g;
		var m;
		while ((m = re.exec(html)) !== null) {
			var id = m[1];
			var title = decodeEntities(m[2]);
			var artist = decodeEntities(m[3]);
			if (!title || seen[id]) continue;
			seen[id] = 1;
			out.push({ id: id, title: title, artist: artist || '未知歌手' });
		}
		return out;
	}

	function decodeEntities(s) {
		return String(s || '')
			.replace(/&amp;/g, '&')
			.replace(/&lt;/g, '<')
			.replace(/&gt;/g, '>')
			.replace(/&quot;/g, '"')
			.replace(/&#39;/g, "'")
			.replace(/&nbsp;/g, ' ')
			.replace(/<[^>]+>/g, '')
			.trim();
	}

	/** 从歌曲页 HTML 里解出真实播放地址 */
	function extractAudioUrl(html) {
		var m = html.match(/encodedUrl\s*=\s*["']([A-Za-z0-9+/=\s]+)["']/);
		if (!m) return '';
		var raw = m[1].replace(/\s/g, '');
		try {
			var binary = atob(raw);
			var bytes = new Uint8Array(binary.length);
			for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
			var url = new TextDecoder().decode(bytes);
			return /^https?:\/\//i.test(url) ? url : '';
		} catch (e) {
			// 部分环境没有 TextDecoder，退回 decodeURIComponent 方案
			try {
				var s = atob(raw);
				return /^https?:\/\//i.test(s) ? s : '';
			} catch (e2) {
				return '';
			}
		}
	}

	/** 从歌曲页 HTML 里解出专辑封面 */
	function extractCover(html) {
		// IN音乐的封面在 <img id="album-cover" ... src="...">
		var m = html.match(/id="album-cover"[^>]*src="([^"]+)"/i) ||
			html.match(/class="record-image"[^>]*src="([^"]+)"/i) ||
			html.match(/property="og:image"[^>]*content="([^"]+)"/i);
		if (!m) return '';
		return String(m[1]).replace(/^http:/, 'https:');
	}

	/** 从歌曲页 HTML 里解出时长（毫秒），页面里形如 "04:29" */
	function extractDuration(html) {
		// 优先 song/detail 里的结构化数据
		var m = html.match(/"duration"\s*:\s*"(\d{1,2}):(\d{2})"/i) ||
			html.match(/id="total-time"[^>]*>\s*(\d{1,2}):(\d{2})/i);
		if (m) {
			return (parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) * 1000;
		}
		return 0;
	}

	/** 逐首解析音频地址（并发 4 路，避免拖太久） */
	function resolveInmp3Songs(list, limit) {
		var items = list.slice(0, limit || 20);
		var results = new Array(items.length);
		var cursor = 0;
		var CONCURRENCY = 4;

		var worker = function () {
			if (cursor >= items.length) return Promise.resolve();
			var idx = cursor++;
			var song = items[idx];
			return fetchText(INMP3 + '/song/' + song.id + '/')
				.then(function (html) {
					var url = extractAudioUrl(html);
					if (url) {
						// 专辑名：页面里 "<span id="music-artist">专辑：xxx</span>"
						var al = html.match(/id="music-artist"[^>]*>\s*专辑[：:]\s*([^<]+)</i);
						results[idx] = {
							id: song.id,          // IN音乐 rid，取歌词必需
							origin: 'inmp3',      // 音源平台标记
							title: song.title,
							artist: song.artist,
							album: al ? decodeEntities(al[1]) : '',
							cover: extractCover(html),
							duration: extractDuration(html),
							url: url.replace(/^http:/, 'https:')
						};
					}
				})
				.catch(function () { /* 单首失败不影响整体 */ })
				.then(function () { return worker(); });
		};

		var runners = [];
		for (var i = 0; i < Math.min(CONCURRENCY, items.length); i++) {
			runners.push(worker());
		}

		return Promise.all(runners).then(function () {
			return results.filter(Boolean);
		});
	}

	/* ---------- 对外：IN音乐网 ---------- */
	Online.IN_CHARTS = IN_CHARTS;

	Online.fetchInmp3Chart = function (chartId, limit) {
		limit = limit || 15;
		return fetchText(INMP3 + '/' + chartId + '/')
			.then(function (html) {
				var list = parseInmp3List(html);
				if (!list.length) throw new Error('榜单解析失败');
				return resolveInmp3Songs(list, limit);
			});
	};

	Online.searchInmp3 = function (keyword, limit) {
		limit = limit || 15;
		var url = INMP3 + '/so/' + encodeURIComponent(keyword);
		return fetchText(url)
			.then(function (html) {
				var list = parseInmp3List(html);
				if (!list.length) return [];
				return resolveInmp3Songs(list, limit);
			});
	};

	global.OnlineMusic = Online;

})(window);
