/*!
 * Auth —— 云仓账号登录（OAuth 2.0 授权码模式）
 *
 * 流程：
 *   1. 跳转云仓授权页 → 用户同意 → 回调 scheme 带 code
 *   2. 把 code 交给「中转服务」换 token（client_secret 只在中转服务里）
 *   3. 拿到 access_token + user 信息，本地保存
 *   4. 后续请求带 Authorization: Bearer <token>
 *
 * 注意：client_secret 绝不能写在这里（APK 会被解包）。
 */
(function (global) {
	'use strict';

	/* ===== 配置 ===== */
	var CONFIG = {
		// 云仓 OAuth 基础地址
		base: 'https://a8c25b8d11c95fd1e.app.workbuddy.host',
		sharecode: 'FKGGNLYUEZ',

		// 云仓「我的应用」里的 Client ID（公开值，不是密钥，可以放前端）
		clientId: 'ycli_c3961ea7cf2e7639aa0b297c',

		// App 的 URL Scheme（需与项目设置里的「URL Scheme」一致）
		scheme: 'mymusic',

		// 使用 PKCE 授权码模式：不需要 client_secret，也不需要服务器
		// （已验证云仓支持 code_challenge / code_verifier）
		enabled: true
	};

	var TOKEN_KEY = 'auth_session.json';

	var session = null;   // { accessToken, expiresAt, user:{id,username,role,sub} }

	/* ---------- 本地存取 ---------- */
	function loadSession() {
		try {
			var raw = localStorage.getItem(TOKEN_KEY);
			session = raw ? JSON.parse(raw) : null;
		} catch (e) {
			session = null;
		}

		// 过期了就当没登录
		if (session && session.expiresAt && Date.now() > session.expiresAt) {
			session = null;
		}
		return session;
	}

	function saveSession(s) {
		session = s;
		try {
			if (s) localStorage.setItem(TOKEN_KEY, JSON.stringify(s));
			else localStorage.removeItem(TOKEN_KEY);
		} catch (e) {}
	}

	/* ---------- 随机串（state / PKCE） ---------- */
	function randomString(len) {
		var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
		var out = '';
		for (var i = 0; i < (len || 32); i++) {
			out += chars.charAt(Math.floor(Math.random() * chars.length));
		}
		return out;
	}

	/* ---------- PKCE 工具 ----------
	 * verifier: 高熵随机串（只存在本地）
	 * challenge: SHA-256(verifier) 的 base64url 编码（发给服务器）
	 * 这样即使授权码被截获，没有 verifier 也换不了 token。
	 */

	function base64UrlEncode(bytes) {
		var bin = '';
		for (var i = 0; i < bytes.length; i++) {
			bin += String.fromCharCode(bytes[i]);
		}
		return btoa(bin)
			.replace(/\+/g, '-')
			.replace(/\//g, '_')
			.replace(/=+$/, '');
	}

	function sha256Base64Url(text) {
		var data = new TextEncoder().encode(text);
		if (global.crypto && global.crypto.subtle) {
			return global.crypto.subtle.digest('SHA-256', data).then(function (buf) {
				return base64UrlEncode(new Uint8Array(buf));
			});
		}
		// 极老环境没有 crypto.subtle：退化为 S256 不可用，返回空（调用方会降级）
		return Promise.resolve('');
	}

	function createVerifier() {
		// RFC 7636 要求 43~128 位，用 URL 安全字符
		return randomString(64);
	}

	/* ---------- 发起登录（PKCE） ---------- */
	function login() {
		var state = randomString(24);
		var verifier = createVerifier();

		// verifier 只留在本地，换 token 时用
		try {
			localStorage.setItem('auth_state', state);
			localStorage.setItem('auth_verifier', verifier);
		} catch (e) {}

		var redirect = CONFIG.scheme + '://oauth/callback';

		return sha256Base64Url(verifier).then(function (challenge) {
			var url = CONFIG.base + '/oauth/authorize' +
				'?sharecode=' + encodeURIComponent(CONFIG.sharecode) +
				'&response_type=code' +
				'&client_id=' + encodeURIComponent(CONFIG.clientId) +
				'&redirect_uri=' + encodeURIComponent(redirect) +
				'&state=' + encodeURIComponent(state);

			// 有 challenge 就带 PKCE 参数（不需要 client_secret）
			if (challenge) {
				url += '&code_challenge=' + encodeURIComponent(challenge) +
					'&code_challenge_method=S256';
			}

			// 优先用系统浏览器打开（WebView 内部跳转可能拿不到自定义 scheme 回调）
			var wc = global.webcat;
			if (wc && wc.app && wc.app.openUri) {
				try {
					wc.app.openUri(url);
					return { ok: true, state: state, pkce: !!challenge };
				} catch (e) {}
			}

			location.href = url;
			return { ok: true, state: state, pkce: !!challenge };
		});
	}

	/* ---------- 处理回调 ---------- */
	/* 由 scheme.open 事件调用，params 里有 code / state */
	function handleCallback(params) {
		if (!params) return Promise.reject(new Error('回调参数为空'));

		if (params.error) {
			return Promise.reject(new Error(params.error_description || params.error));
		}

		var code = params.code;
		if (!code) return Promise.reject(new Error('回调里没有 code'));

		// 校验 state 防 CSRF
		var expect = '';
		try { expect = localStorage.getItem('auth_state') || ''; } catch (e) {}
		if (expect && params.state && params.state !== expect) {
			return Promise.reject(new Error('state 校验失败，请重新登录'));
		}

		if (!CONFIG.enabled || !CONFIG.clientId) {
			// 没配 Client ID：本地体验模式（不联网）
			return Promise.resolve(createLocalSession(code));
		}

		// PKCE：用本地保存的 verifier 去换 token（不需要 client_secret）
		return exchangeToken(code).then(function (data) {
			var s = {
				accessToken: data.access_token,
				expiresAt: Date.now() + ((data.expires_in || 2592000) * 1000),
				user: normalizeUser(data.user)
			};
			saveSession(s);

			// 用完了就清掉，防止重放
			try { localStorage.removeItem('auth_verifier'); } catch (e) {}

			return s;
		});
	}

	/* 用 code + code_verifier 换 token（PKCE，无 client_secret）
	 * 已实测：云仓支持 code_challenge / code_verifier，
	 * 不带 secret 时接口不再返回 invalid_client。 */
	function exchangeToken(code) {
		var verifier = '';
		try { verifier = localStorage.getItem('auth_verifier') || ''; } catch (e) {}

		var payload = {
			grant_type: 'authorization_code',
			code: code,
			client_id: CONFIG.clientId,
			redirect_uri: CONFIG.scheme + '://oauth/callback'
		};
		if (verifier) payload.code_verifier = verifier;

		var endpoint = CONFIG.base + '/oauth/token?sharecode=' +
			encodeURIComponent(CONFIG.sharecode);

		function handle(data) {
			if (!data) throw new Error('登录服务没有返回内容');
			if (data.access_token) return data;

			var err = data.error || '';
			if (err === 'invalid_client') {
				throw new Error('客户端校验失败（Client ID 不对，或该应用要求 client_secret）');
			}
			if (err === 'invalid_grant') {
				throw new Error('授权码已失效，请重新登录');
			}
			if (err === 'invalid_request') {
				throw new Error('登录请求参数不完整，请重试');
			}
			throw new Error(data.error_description || err || '换取 token 失败');
		}

		// 优先用原生网络（无 CORS 限制）
		var wc = global.webcat;
		if (wc && wc.network && wc.network.request) {
			return wc.network.request({
				method: 'POST',
				url: endpoint,
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			}).then(function (r) {
				if (r && r.ok === false) throw new Error(r.error || '登录请求失败');
				var body = r && (r.body !== undefined ? r.body : r.data);
				var data = typeof body === 'string' ? JSON.parse(body) : body;
				return handle(data);
			});
		}

		return fetch(endpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload)
		}).then(function (res) { return res.json(); })
			.then(handle);
	}

	/* 本地体验模式：不联网，造一个本地用户 */
	function createLocalSession(code) {
		var name = '本地用户';
		var s = {
			accessToken: 'local_' + randomString(16),
			expiresAt: Date.now() + 30 * 24 * 3600 * 1000,
			local: true,
			user: { id: 0, sub: 'local_0', username: name, role: 'user' }
		};
		saveSession(s);
		return s;
	}

	function normalizeUser(u) {
		u = u || {};
		return {
			id: u.id || 0,
			sub: u.sub || ('yc_' + (u.id || 0)),
			username: u.username || '用户',
			role: u.role || 'user'
		};
	}

	/* ---------- 登出 ---------- */
	function logout() {
		saveSession(null);
		try { localStorage.removeItem('auth_state'); } catch (e) {}
	}

	/* ---------- 对外 ---------- */
	global.Auth = {
		config: CONFIG,

		init: function () {
			loadSession();

			// 监听自定义 scheme 回调：mymusic://oauth/callback?code=xxx&state=xxx
			var wc = global.webcat;
			if (wc && wc.on) {
				try {
					wc.on('scheme.open', function (e) {
						if (!e) return;
						if (e.host !== 'oauth') return;

						var p = e.params || {};
						global.Auth._emit('callback', p);
					});
				} catch (e) {}
			}

			return this;
		},

		/* 简单事件订阅 */
		_listeners: {},
		on: function (evt, fn) {
			(this._listeners[evt] || (this._listeners[evt] = [])).push(fn);
			return this;
		},
		_emit: function (evt, data) {
			(this._listeners[evt] || []).forEach(function (fn) {
				try { fn(data); } catch (e) { console.warn(e); }
			});
		},

		isLoggedIn: function () {
			if (!session) return false;
			if (session.expiresAt && Date.now() > session.expiresAt) {
				session = null;
				return false;
			}
			return true;
		},

		getUser: function () {
			return session ? session.user : null;
		},

		getToken: function () {
			return session ? session.accessToken : '';
		},

		isLocalMode: function () {
			return !!(session && session.local);
		},

		login: login,
		logout: logout,
		handleCallback: handleCallback
	};

})(window);
