/*!
 * Cloud —— 云仓应用数据库（appdb）同步
 *
 * 每个登录用户的数据由云仓按 user 隔离，A 用户看不到 B 用户的数据。
 * 请求必须带用户自己的 access_token，不需要 client_secret。
 *
 * 表结构：
 *   favs        收藏的歌曲
 *   playlist    播放列表（顺序即 position）
 *   artist_pref 歌手偏好权重（个性化推荐用）
 *   kv          杂项键值（模式、音量等）
 */
(function (global) {
	'use strict';

	var BASE = 'https://a8c25b8d11c95fd1e.app.workbuddy.host';
	var SHARECODE = 'FKGGNLYUEZ';

	var ready = false;        // 表是否已建好
	var readyPromise = null;

	/* ---------- 底层请求 ---------- */
	function sqlRequest(sql) {
		var Auth = global.Auth;
		var token = Auth ? Auth.getToken() : '';

		if (!token) {
			return Promise.reject(new Error('未登录，无法同步'));
		}

		var url = BASE + '/api/appdb/query?sharecode=' + encodeURIComponent(SHARECODE);
		var payload = { sql: sql };

		// SQL 含中文时网关可能拦截，这里统一走 base64
		try {
			payload = { sql_b64: btoa(unescape(encodeURIComponent(sql))) };
		} catch (e) {
			payload = { sql: sql };
		}

		var wc = global.webcat;
		if (wc && wc.network && wc.network.request) {
			return wc.network.request({
				method: 'POST',
				url: url,
				headers: {
					'Content-Type': 'application/json',
					'Authorization': 'Bearer ' + token
				},
				body: JSON.stringify(payload)
			}).then(function (r) {
				if (r && r.ok === false) throw new Error(r.error || '数据库请求失败');
				var body = r && (r.body !== undefined ? r.body : r.data);
				return typeof body === 'string' ? JSON.parse(body) : body;
			});
		}

		return fetch(url, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': 'Bearer ' + token
			},
			body: JSON.stringify(payload)
		}).then(function (res) { return res.json(); });
	}

	/* 执行写操作 */
	function exec(sql) {
		return sqlRequest(sql).then(function (res) {
			if (res && res.ok === false) {
				throw new Error(res.error || res.error_description || 'SQL 执行失败');
			}
			return res;
		});
	}

	/* 查询，返回对象数组 */
	function query(sql) {
		return sqlRequest(sql).then(function (res) {
			if (!res || res.ok === false) {
				throw new Error((res && (res.error || res.error_description)) || '查询失败');
			}
			var cols = res.columns || [];
			var rows = res.rows || [];
			return rows.map(function (row) {
				var o = {};
				// 兼容 rows 为数组或对象两种形式
				if (Array.isArray(row)) {
					cols.forEach(function (c, i) { o[c] = row[i]; });
				} else {
					o = row;
				}
				return o;
			});
		});
	}

	/* SQL 值转义 */
	function esc(v) {
		if (v === null || v === undefined) return 'NULL';
		if (typeof v === 'number') return String(v);
		return "'" + String(v).replace(/'/g, "''") + "'";
	}

	/* ---------- 建表 ---------- */
	function ensureTables() {
		if (ready) return Promise.resolve();
		if (readyPromise) return readyPromise;

		readyPromise = exec(
			'CREATE TABLE IF NOT EXISTS favs (' +
			'  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
			'  song_id TEXT, rid TEXT, origin TEXT,' +
			'  title TEXT, artist TEXT, album TEXT, cover TEXT,' +
			'  url TEXT, path TEXT, source TEXT,' +
			'  created_at INTEGER' +
			');'
		)
			.then(function () {
				return exec(
					'CREATE TABLE IF NOT EXISTS playlist (' +
					'  id INTEGER PRIMARY KEY AUTOINCREMENT,' +
					'  song_id TEXT, rid TEXT, origin TEXT,' +
					'  title TEXT, artist TEXT, album TEXT, cover TEXT,' +
					'  url TEXT, path TEXT, source TEXT,' +
					'  duration INTEGER DEFAULT 0,' +
					'  position INTEGER DEFAULT 0' +
					');'
				);
			})
			.then(function () {
				return exec(
					'CREATE TABLE IF NOT EXISTS artist_pref (' +
					'  name TEXT PRIMARY KEY,' +
					'  weight INTEGER DEFAULT 0,' +
					'  updated_at INTEGER' +
					');'
				);
			})
			.then(function () {
				return exec(
					'CREATE TABLE IF NOT EXISTS kv (' +
					'  k TEXT PRIMARY KEY,' +
					'  v TEXT' +
					');'
				);
			})
			.then(function () {
				ready = true;
			})
			.catch(function (err) {
				// 建表失败：下次重试
				readyPromise = null;
				throw err;
			});

		return readyPromise;
	}

	/* ================= 收藏 ================= */
	function saveFavs(list) {
		return ensureTables()
			.then(function () { return exec('DELETE FROM favs;'); })
			.then(function () {
				if (!list || !list.length) return;

				// 分批插入，避免超长 SQL
				var chunks = [];
				var size = 12;
				for (var i = 0; i < list.length; i += size) {
					chunks.push(list.slice(i, i + size));
				}

				return chunks.reduce(function (chain, part) {
					return chain.then(function () {
						var values = part.map(function (f) {
							return '(' +
								esc(f.songId || '') + ',' +
								esc(f.rid || '') + ',' +
								esc(f.origin || '') + ',' +
								esc(f.title || '') + ',' +
								esc(f.artist || '') + ',' +
								esc(f.album || '') + ',' +
								esc(f.cover || '') + ',' +
								esc(f.url || '') + ',' +
								esc(f.path || '') + ',' +
								esc(f.source || '') + ',' +
								Date.now() +
								')';
						}).join(',');

						return exec(
							'INSERT INTO favs ' +
							'(song_id,rid,origin,title,artist,album,cover,url,path,source,created_at) VALUES ' +
							values + ';'
						);
					});
				}, Promise.resolve());
			});
	}

	function loadFavs() {
		return ensureTables()
			.then(function () {
				return query('SELECT * FROM favs ORDER BY created_at DESC;');
			})
			.then(function (rows) {
				return rows.map(function (r) {
					return {
						songId: r.song_id || '',
						rid: r.rid || '',
						origin: r.origin || '',
						title: r.title || '',
						artist: r.artist || '',
						album: r.album || '',
						cover: r.cover || '',
						url: r.url || '',
						path: r.path || '',
						source: r.source || ''
					};
				});
			});
	}

	/* ================= 播放列表 ================= */
	function savePlaylist(tracks) {
		return ensureTables()
			.then(function () { return exec('DELETE FROM playlist;'); })
			.then(function () {
				if (!tracks || !tracks.length) return;

				var chunks = [];
				var size = 10;
				for (var i = 0; i < tracks.length; i += size) {
					chunks.push({ list: tracks.slice(i, i + size), offset: i });
				}

				return chunks.reduce(function (chain, part) {
					return chain.then(function () {
						var values = part.list.map(function (t, idx) {
							return '(' +
								esc(t.songId || '') + ',' +
								esc(t.rid || '') + ',' +
								esc(t.origin || '') + ',' +
								esc(t.title || '') + ',' +
								esc(t.artist || '') + ',' +
								esc(t.album || '') + ',' +
								esc(t.cover || '') + ',' +
								esc(t.url || '') + ',' +
								esc(t.path || '') + ',' +
								esc(t.source || '') + ',' +
								(t.duration || 0) + ',' +
								(part.offset + idx) +
								')';
						}).join(',');

						return exec(
							'INSERT INTO playlist ' +
							'(song_id,rid,origin,title,artist,album,cover,url,path,source,duration,position) VALUES ' +
							values + ';'
						);
					});
				}, Promise.resolve());
			});
	}

	function loadPlaylist() {
		return ensureTables()
			.then(function () {
				return query('SELECT * FROM playlist ORDER BY position ASC;');
			})
			.then(function (rows) {
				return rows.map(function (r) {
					return {
						songId: r.song_id || '',
						rid: r.rid || '',
						origin: r.origin || '',
						title: r.title || '',
						artist: r.artist || '',
						album: r.album || '',
						cover: r.cover || '',
						url: r.url || '',
						path: r.path || '',
						source: r.source || '',
						duration: r.duration || 0
					};
				});
			});
	}

	/* ================= 歌手偏好 ================= */
	function savePrefs(prefObj) {
		return ensureTables()
			.then(function () { return exec('DELETE FROM artist_pref;'); })
			.then(function () {
				var names = Object.keys(prefObj || {});
				if (!names.length) return;

				var chunks = [];
				var size = 15;
				for (var i = 0; i < names.length; i += size) {
					chunks.push(names.slice(i, i + size));
				}

				return chunks.reduce(function (chain, part) {
					return chain.then(function () {
						var values = part.map(function (n) {
							return '(' + esc(n) + ',' + (prefObj[n] || 0) + ',' + Date.now() + ')';
						}).join(',');
						return exec('INSERT INTO artist_pref (name,weight,updated_at) VALUES ' + values + ';');
					});
				}, Promise.resolve());
			});
	}

	function loadPrefs() {
		return ensureTables()
			.then(function () {
				return query('SELECT name, weight FROM artist_pref;');
			})
			.then(function (rows) {
				var out = {};
				rows.forEach(function (r) {
					if (r.name) out[r.name] = r.weight || 0;
				});
				return out;
			});
	}

	/* ================= 键值（模式/音量） ================= */
	function setKV(k, v) {
		return ensureTables()
			.then(function () {
				return exec('DELETE FROM kv WHERE k=' + esc(k) + ';');
			})
			.then(function () {
				return exec('INSERT INTO kv (k,v) VALUES (' + esc(k) + ',' + esc(String(v)) + ');');
			});
	}

	function getKV(k) {
		return ensureTables()
			.then(function () {
				return query('SELECT v FROM kv WHERE k=' + esc(k) + ';');
			})
			.then(function (rows) {
				return rows.length ? rows[0].v : null;
			});
	}

	/* ---------- 对外 ---------- */
	global.Cloud = {
		ensureTables: ensureTables,
		saveFavs: saveFavs,
		loadFavs: loadFavs,
		savePlaylist: savePlaylist,
		loadPlaylist: loadPlaylist,
		savePrefs: savePrefs,
		loadPrefs: loadPrefs,
		setKV: setKV,
		getKV: getKV,
		query: query,
		exec: exec
	};

})(window);
