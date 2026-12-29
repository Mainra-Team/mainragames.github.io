(function (root, factory) {
    'use strict';
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.createCandidateAdmin = factory();
})(typeof window === 'undefined' ? globalThis : window, function () {
    'use strict';
    const ORIGIN = 'https://kkohnouumrfyurrsgluv.supabase.co';
    const normalizeEmail = value => typeof value==='string' ? value.trim().toLowerCase() : '';
    const validEmail = value => value.length<=254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && !/[\x00-\x1f\x7f]/.test(value);
    const MODE = 'candidate-readonly-v1';
    const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const specs = Object.freeze({
        games: ['games', 'id,title,category,status,platform,rating,featured,releaseDate', 'sort_order.asc,title.asc', 100],
        highlight: ['site_settings','key,value','key.asc',1],
        reviews: ['game_reviews','game_id,author_name,content,star_rating,review_timestamp,reply_text,replySentAt,lang','review_timestamp.desc.nullslast',100],
        vitals: ['game_vitals_metrics','game_id,crash_rate,anr_rate,distinct_users,health_status,synced_at','game_id.asc',100],
        conversions: ['game_conversion_metrics','game_id,metric_date,country,traffic_source,visitors,acquisitions,conversion_rate,synced_at','metric_date.desc',100],
        products: ['game_inapp_products','game_id,sku,title,status,purchase_type,currency,formatted_price,synced_at','game_id.asc,sku.asc',100],
        refunds: ['game_voided_purchases','game_id,voided_time_millis,voided_source_label,voided_reason_label,voided_quantity,is_fraud_or_chargeback,synced_at','voided_time_millis.desc.nullslast',100],
        social: ['social_broadcasts','title,content,channels,status,published_at','published_at.desc.nullslast',100],
        inbox: ['contact_messages','name,email,subject,message,status,created_at,reply_notes','created_at.desc.nullslast',100]
    });
    const groups = Object.freeze({
        catalog: ['games','highlight'], reviews: ['reviews'], analytics: ['vitals','conversions'],
        commerce: ['products','refunds'], social: ['social'], inbox: ['inbox'], access: []
    });
    const err = code => Object.assign(new Error(code), {code});
    const validConfig = c => c && c.mode === MODE && c.url === ORIGIN && typeof c.key === "string" && /^sb_publishable_[A-Za-z0-9_-]+$/.test(c.key);
    function makeSession(payload, clock, email) {
        if (!payload || typeof payload.access_token !== 'string' || !payload.access_token ||
            typeof payload.refresh_token !== 'string' || !payload.refresh_token ||
            !Number.isFinite(payload.expires_in) || payload.expires_in < 1 ||
            payload.expires_in > 86400) throw err('AUTH');
        return {access: payload.access_token, refresh: payload.refresh_token,
            expiresAt: clock() + payload.expires_in * 1000, uid: null, email};
    }
    return function createCandidateAdmin(config, fetchImpl, clock = Date.now) {
        const ready = validConfig(config);
        const key = ready ? config.key : "";
        let generation = 0, view = 0, session = null, loginAbort = null, readAbort = null;
        function clear() {
            generation++; view++;
            loginAbort?.abort(); readAbort?.abort();
            loginAbort = readAbort = null;
            session = null;
        }
        function current(g, v) {
            if (generation !== g || (v !== undefined && v !== view)) throw err('STALE');
        }
        async function request(path, method, token, body, signal) {
            if (!ready) throw err('HELD');
            // Only the internal route constructors below can request network IO.
            // Reject redirects, cookies, referrers, and all non-candidate origins.
            const u = new URL(path, ORIGIN);
            if (u.origin !== ORIGIN || u.username || u.password || u.hash) throw err('BLOCKED');
            const rest = /^\/rest\/v1\/(games|site_settings|admin_users|game_reviews|game_vitals_metrics|game_conversion_metrics|game_inapp_products|game_voided_purchases|social_broadcasts|contact_messages)$/.test(u.pathname);
            const auth = (u.pathname === '/auth/v1/token' && method === 'POST' &&
                ['?grant_type=password','?grant_type=refresh_token'].includes(u.search)) ||
                (u.pathname === '/auth/v1/user' && method === 'GET' && !u.search) ||
                (u.pathname === '/auth/v1/logout' && method === 'POST' && u.search === '?scope=local');
            if (!(auth || (rest && method === 'GET' && body === undefined && token))) throw err('BLOCKED');
            const headers = {apikey: key, Accept: 'application/json'};
            if (token) headers.Authorization = 'Bearer ' + token;
            if (body !== undefined) headers['Content-Type'] = 'application/json';
            let response;
            const timed = new AbortController();
            const abort = () => timed.abort();
            if (signal?.aborted) timed.abort();
            else signal?.addEventListener('abort', abort, {once:true});
            const timeout = setTimeout(abort, 12000);
            try {
                response = await fetchImpl(u.href, {method, headers, body: body === undefined ? undefined : JSON.stringify(body),
                    signal: timed.signal, credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', cache:'no-store'});
                if (!response.ok) throw err(response.status === 401 ? 'AUTH' : 'UNAVAILABLE');
                return u.pathname === '/auth/v1/logout' ? null : await response.json();
            } catch (e) {
                if (e && ['AUTH','UNAVAILABLE'].includes(e.code)) throw e;
                throw err(signal?.aborted ? 'STALE' : 'UNAVAILABLE');
            } finally { clearTimeout(timeout); signal?.removeEventListener('abort',abort); }
        }
        async function verify(s, signal) {
            // getUser: server validates the current access token; never trust a
            // cached/auth response's user or decoded JWT claims.
            const user = await request('/auth/v1/user','GET',s.access,undefined,signal);
            if (!user || typeof user.id !== 'string' || !UUID.test(user.id) ||
                !validEmail(normalizeEmail(user.email)) || normalizeEmail(user.email) !== s.email ||
                (s.uid && s.uid !== user.id)) throw err('AUTH');
            const qs = new URLSearchParams({select:'user_id',user_id:'eq.' + user.id,limit:'2'});
            const rows = await request('/rest/v1/admin_users?' + qs,'GET',s.access,undefined,signal);
            if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.user_id !== user.id) throw err('AUTH');
            s.uid = user.id;
            return {email: s.email};
        }
        async function logoutSession(s) {
            if (!s?.access) return;
            try { await request('/auth/v1/logout?scope=local','POST',s.access,undefined,undefined); }
            catch (_) { /* local session is already discarded; never retry automatically */ }
        }
        async function signIn(email,password) {
            clear();
            if (!ready) throw err('HELD');
            const entered = normalizeEmail(email);
            if (!validEmail(entered) || typeof password !== 'string' || !password)
                throw err('AUTH');
            const g = generation, ac = new AbortController();
            loginAbort = ac;
            let s;
            try {
                const raw = await request('/auth/v1/token?grant_type=password','POST',null,{email:entered,password},ac.signal);
                s = makeSession(raw,clock,entered);
                current(g);
                const user = await verify(s,ac.signal);
                current(g);
                session = s;
                return user;
            } catch(e) {
                // A late cancelled response can never mount a shell; revoke any
                // token we actually received, without disturbing a new login.
                if (s) void logoutSession(s);
                if (g !== generation) throw err('STALE');
                session = null;
                throw err(e?.code === 'AUTH' ? 'AUTH' : 'UNAVAILABLE');
            } finally { if (g === generation) loginAbort = null; }
        }
        async function signOut() {
            const s = session;
            clear();
            await logoutSession(s);
        }
        async function readTab(tab) {
            if (!Object.prototype.hasOwnProperty.call(groups,tab)) throw err('BLOCKED');
            if (!session) throw err('AUTH');
            readAbort?.abort();
            const g = generation, v = ++view, ac = new AbortController();
            readAbort = ac;
            let s = session;
            try {
                // Refresh before expiry. A new local tab cannot authorize
                // itself on a stale response after cancel/signout/navigation.
                if (s.expiresAt - clock() <= 30000) {
                    const refreshed = await request('/auth/v1/token?grant_type=refresh_token','POST',null,{refresh_token:s.refresh},ac.signal);
                    current(g,v);
                    const next = makeSession(refreshed,clock,s.email);
                    next.uid = s.uid;
                    s = next;
                }
                const user = await verify(s,ac.signal);
                current(g,v);
                session = s;
                const results = [];
                for (const key of groups[tab]) {
                    current(g,v);
                    const [table,select,order,limit] = specs[key];
                    const qs = new URLSearchParams({select,order,limit:String(limit)});
                    if (key === 'highlight') qs.set('key','eq.highlight');
                    try {
                        const rows = await request('/rest/v1/' + table + '?' + qs,'GET',s.access,undefined,ac.signal);
                        current(g,v);
                        if (!Array.isArray(rows) || rows.length > limit ||
                            rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) throw err('UNAVAILABLE');
                        results.push({key,rows,limit});
                    } catch(e) {
                        current(g,v);
                        if (e?.code === 'AUTH') throw e;
                        results.push({key,error:true,limit});
                    }
                }
                current(g,v);
                return {user,results,expiresAt: s.expiresAt};
            } catch(e) {
                if (g !== generation || v !== view) throw err('STALE');
                const old = session;
                clear();
                void logoutSession(s || old);
                throw err(e?.code === 'AUTH' ? 'AUTH' : 'UNAVAILABLE');
            } finally { if (g === generation && v === view) readAbort = null; }
        }
        return Object.freeze({ready,signIn,signOut,cancel:clear,readTab});
    };
});
