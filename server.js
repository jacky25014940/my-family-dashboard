console.log("==========================================");
console.log("   🚀 伺服器已啟動 - 版本: 20261221        ");
console.log(" 支援多種(LINE,WhatsApp,Wechat)通訊軟體    ");
console.log("==========================================");

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { fetchUberTrackingData } = require('./uberTracker');

const SECRET_KEY = "my_innovation_secret_2026";
const ADMIN_SECRET_KEY = "admin_secure_key_2026";
const ICS_CONFIG_FILE = path.resolve(__dirname, 'ics_config.json');
const ROOM_CONFIG_FILE = path.resolve(__dirname, 'room_config.json');

// Google Oauth2
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || "https://titan-family-dashboard-poc.onrender.com/auth/google/callback";
const GOOGLE_AUTH_TTL_MS = 10 * 60 * 1000; // 10 分鐘逾時
const pendingGoogleAuthStates = new Map();

// LINE
const LINE_CHANNEL_SECRET = process.env.LINE_CHANNEL_SECRET || "";
const LINE_CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || "";
const DEFAULT_LINE_DASHBOARD = process.env.LINE_DEFAULT_DASHBOARD || "demo_tv";
const LINE_BINDINGS_FILE = path.resolve(__dirname, 'line_bindings.json');
const lineBindings = new Map(); // routeKey (groupId/roomId/userId) -> { targetDashboard, updatedAt, boundBy }
const TVNOTE_PREFIXES = ['/tpvnote'];
// WhatsApp Business Cloud API
const WA_VERIFY_TOKEN = process.env.WA_VERIFY_TOKEN || "";
const WA_APP_SECRET = process.env.WA_APP_SECRET || "";
const WA_ACCESS_TOKEN = process.env.WA_ACCESS_TOKEN || "";
const WA_PHONE_NUMBER_ID = process.env.WA_PHONE_NUMBER_ID || "";
// wechat
const WX_TOKEN = process.env.WX_TOKEN || "tpv_wechat_secure_2026";

function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildTvMessageRegex(prefixes) {
    const escapedList = (prefixes || [])
        .map(function (p) { return escapeRegex(String(p || '').trim()); })
        .filter(function (p) { return p.length > 0; });

    if (escapedList.length === 0) return null;

    // 依長度由長到短排序，避免較短前綴先匹配
    escapedList.sort(function (a, b) { return b.length - a.length; });

    return new RegExp('^(?:' + escapedList.join('|') + ')(?:\\s+|$)', 'i');
}

const TV_MESSAGE_PREFIX_REGEX = buildTvMessageRegex(TVNOTE_PREFIXES);

function stripLineNotePrefix(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return '';

    for (let i = 0; i < TVNOTE_PREFIXES.length; i++) {
        const prefix = TVNOTE_PREFIXES[i];
        if (!prefix) continue;

        // 比對前綴後必須接著空白或字串結尾，避免誤裁像 "/noteabc" 這類詞
        const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp('^' + escaped + '(?:\\s+|$)', 'i');
        if (re.test(text)) {
            return text.replace(re, '').trim();
        }
    }

    return text;
}
function loadLineBindings() {
    try {
        if (!fs.existsSync(LINE_BINDINGS_FILE)) return;
        const raw = fs.readFileSync(LINE_BINDINGS_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            lineBindings.clear();
            for (const key in parsed) {
                if (Object.prototype.hasOwnProperty.call(parsed, key) && parsed[key]) {
                    lineBindings.set(key, parsed[key]);
                }
            }
            console.log(`[LINE 綁定] 已載入 ${lineBindings.size} 筆綁定設定`);
        }
    } catch (e) {
        console.error('[LINE 綁定] 載入 line_bindings.json 失敗:', e.message);
    }
}

function saveLineBindings() {
    try {
        const obj = {};
        for (const [key, val] of lineBindings.entries()) {
            obj[key] = val;
        }
        fs.writeFileSync(LINE_BINDINGS_FILE, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
        console.error('[LINE 綁定] 儲存 line_bindings.json 失敗:', e.message);
    }
}

loadLineBindings();

function resolveLineTargetDashboard(src) {
    const s = src || {};
    const roomKey = s.groupId || s.roomId || s.userId || '';
    const userKey = s.userId || '';

    if (roomKey && lineBindings.has(roomKey) && lineBindings.get(roomKey).targetDashboard) {
        return lineBindings.get(roomKey).targetDashboard;
    }
    if (userKey && lineBindings.has(userKey) && lineBindings.get(userKey).targetDashboard) {
        return lineBindings.get(userKey).targetDashboard;
    }

    return DEFAULT_LINE_DASHBOARD;
}
function resolveDashboardByBindingKey(bindingKey) {
    const key = bindingKey ? String(bindingKey).trim() : '';
    if (key && lineBindings.has(key) && lineBindings.get(key).targetDashboard) {
        return lineBindings.get(key).targetDashboard;
    }
    return DEFAULT_LINE_DASHBOARD;
}

function replyLineMessage(replyToken, text) {
    if (!replyToken || !LINE_CHANNEL_ACCESS_TOKEN || !text) return;
    const bodyStr = JSON.stringify({
        replyToken: replyToken,
        messages: [{ type: 'text', text: String(text).slice(0, 2000) }]
    });

    const reqOptions = {
        hostname: 'api.line.me',
        path: '/v2/bot/message/reply',
        method: 'POST',
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Authorization': `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`,
            'Content-Length': Buffer.byteLength(bodyStr)
        }
    };

    const replyReq = https.request(reqOptions, (replyRes) => {
        replyRes.on('data', () => {});
    });
    replyReq.on('error', (err) => {
        console.error('[LINE Reply] 回覆失敗:', err.message);
    });
    replyReq.write(bodyStr);
    replyReq.end();
}
function sendWhatsAppTextReply(toWaId, text) {
    if (!toWaId || !WA_ACCESS_TOKEN || !WA_PHONE_NUMBER_ID || !text) return;

    const bodyStr = JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: String(toWaId),
        type: 'text',
        text: {
            preview_url: false,
            body: String(text).slice(0, 4000)
        }
    });

    const reqOptions = {
        hostname: 'graph.facebook.com',
        path: `/v21.0/${encodeURIComponent(WA_PHONE_NUMBER_ID)}/messages`,
        method: 'POST',
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Authorization': `Bearer ${WA_ACCESS_TOKEN}`,
            'Content-Length': Buffer.byteLength(bodyStr)
        }
    };

    const waReq = https.request(reqOptions, (waRes) => {
        let raw = '';
        waRes.on('data', (chunk) => { raw += chunk; });
        waRes.on('end', () => {
            if (waRes.statusCode < 200 || waRes.statusCode >= 300) {
                console.error('[WhatsApp Reply] 回覆狀態碼異常:', waRes.statusCode, raw);
            }
        });
    });

    waReq.on('error', (err) => {
        console.error('[WhatsApp Reply] 回覆失敗:', err.message);
    });
    waReq.write(bodyStr);
    waReq.end();
}

function verifyLineSignature(rawBodyBuf, signatureHeader, channelSecret) {
    if (!channelSecret || !signatureHeader || !Buffer.isBuffer(rawBodyBuf)) {
        return false;
    }
    const expectedBase64 = crypto
        .createHmac("sha256", channelSecret)
        .update(rawBodyBuf)
        .digest("base64");

    const actualBuf = Buffer.from(String(signatureHeader), "utf8");
    const expectedBuf = Buffer.from(expectedBase64, "utf8");
    if (actualBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
function verifyWhatsAppSignature(rawBodyBuf, signatureHeader, appSecret) {
    if (!appSecret || !signatureHeader || !Buffer.isBuffer(rawBodyBuf)) {
        return false;
    }
    const sigStr = String(signatureHeader).trim();
    if (!sigStr.startsWith('sha256=')) return false;

    const actualHex = sigStr.slice(7).trim();
    const expectedHex = crypto
        .createHmac('sha256', appSecret)
        .update(rawBodyBuf)
        .digest('hex');

    const actualBuf = Buffer.from(actualHex, 'utf8');
    const expectedBuf = Buffer.from(expectedHex, 'utf8');
    if (actualBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
}
function verifyWeChatSignature(signature, timestamp, nonce, token) {
    if (!signature || !timestamp || !nonce || !token) return false;
    const rawStr = [String(token), String(timestamp), String(nonce)].sort().join('');
    const expectedHex = crypto.createHash('sha1').update(rawStr, 'utf8').digest('hex');

    const actualBuf = Buffer.from(String(signature).trim().toLowerCase(), 'utf8');
    const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'utf8');
    if (actualBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function extractXmlTag(xmlStr, tagName) {
    const str = String(xmlStr || '');
    const cdataRe = new RegExp('<' + tagName + '><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/' + tagName + '>', 'i');
    const cdataMatch = str.match(cdataRe);
    if (cdataMatch) return cdataMatch[1].trim();

    const plainRe = new RegExp('<' + tagName + '>([\\s\\S]*?)<\\/' + tagName + '>', 'i');
    const plainMatch = str.match(plainRe);
    return plainMatch ? plainMatch[1].trim() : '';
}

function escapeXmlCdata(text) {
    return String(text || '').replace(/\]\]>/g, ']]]]><![CDATA[>');
}

function buildWeChatTextXml(toUserName, fromUserName, content) {
    const createTime = Math.floor(Date.now() / 1000);
    return (
        '<xml>' +
        '<ToUserName><![CDATA[' + escapeXmlCdata(toUserName) + ']]></ToUserName>' +
        '<FromUserName><![CDATA[' + escapeXmlCdata(fromUserName) + ']]></FromUserName>' +
        '<CreateTime>' + createTime + '</CreateTime>' +
        '<MsgType><![CDATA[text]]></MsgType>' +
        '<Content><![CDATA[' + escapeXmlCdata(String(content).slice(0, 1500)) + ']]></Content>' +
        '</xml>'
    );
}

function formatLineMessageText(messageObj) {
    if (!messageObj) return "";
    if (messageObj.type === "text") return String(messageObj.text || "").trim();
    if (messageObj.type === "sticker") return "[貼圖]";
    if (messageObj.type === "image") return "[圖片]";
    if (messageObj.type === "video") return "[影片]";
    if (messageObj.type === "audio") return "[語音]";
    return `[${messageObj.type || "訊息"}]`;
}
function formatWhatsAppMessageText(msgObj) {
    if (!msgObj) return '';
    if (msgObj.type === 'text' && msgObj.text && msgObj.text.body) {
        return String(msgObj.text.body).trim();
    }
    if (msgObj.type === 'image') return '[圖片]';
    if (msgObj.type === 'video') return '[影片]';
    if (msgObj.type === 'audio') return '[語音]';
    if (msgObj.type === 'sticker') return '[貼圖]';
    if (msgObj.type === 'document') return '[檔案]';
    return `[${msgObj.type || '訊息'}]`;
}

const seenLineEventIds = new Set();
function isDuplicateLineEvent(eventId) {
    if (!eventId) return false;
    if (seenLineEventIds.has(eventId)) return true;
    seenLineEventIds.add(eventId);
    if (seenLineEventIds.size > 5000) {
        const oldestKey = seenLineEventIds.values().next().value;
        seenLineEventIds.delete(oldestKey);
    }
    return false;
}

function readRawBodyBuffer(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on("data", (chunk) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}

function fetchLineDisplayName(userId) {
    return new Promise((resolve) => {
        if (!userId || !LINE_CHANNEL_ACCESS_TOKEN) {
            console.log(`userId ${userId}`);
            resolve("LINE 留言");
            return;
        }
        const profileReq = https.request({
            hostname: "api.line.me",
            path: `/v2/bot/profile/${encodeURIComponent(userId)}`,
            method: "GET",
            headers: {
                "Authorization": `Bearer ${LINE_CHANNEL_ACCESS_TOKEN}`
            }
        }, (profileRes) => {
            let raw = "";
            profileRes.on("data", (chunk) => { raw += chunk; });
            profileRes.on("end", () => {
                if (profileRes.statusCode !== 200) {
                    console.warn(`[LINE Profile] 取得顯示名稱失敗 (userId: ${userId}, status: ${profileRes.statusCode})`, raw);
                    const tail = String(userId || '').slice(-4);
                    const sender = tail ? `ID:${tail} 留言` : 'LINE 留言';
                    resolve(sender);
                    return;
                }
                try {
                    const info = JSON.parse(raw);
                    console.log(`displayName ${info.displayName}`);
                    resolve(info.displayName || "LINE 留言");
                } catch (e) {
                    console.log(`error ${e}`)
                    resolve("LINE 留言");
                }
            });
        });
        profileReq.on("error", () => {
            console.log(`profileReq error`);
            resolve("LINE 留言");
        });
        profileReq.end();
    });
}

function forwardLineNoteToDashboard(targetDashboard, packet) {
    const dashKey = String(targetDashboard || DEFAULT_LINE_DASHBOARD).trim();
    const tvSockets = dashboardRooms.get(dashKey);
    if (!tvSockets || tvSockets.size === 0) {
        console.warn(`[LINE Webhook] 目標電視 [${dashKey}] 目前不在線上，訊息未即時推播`);
        broadcastAdminLog(`[LINE Webhook] 目標電視 [${dashKey}] 未上線，略過即時推播`, dashKey);
        return false;
    }

    let sent = 0;
    for (const tvSock of tvSockets) {
        if (!tvSock.destroyed) {
            sendWs(tvSock, packet);
            sent++;
        }
    }
    console.log(`[LINE Webhook] 已轉發留言至 TV [${dashKey}] (${sent} 條連線): ${packet.senderName} -> ${packet.text}`);
    broadcastAdminLog(`[LINE Webhook] ${packet.senderName}: ${packet.text}`, dashKey);
    return sent > 0;
}

// Uber Fetch
const UBER_FETCH_S = 5; // 每 5 秒抓取一次 Uber 訂單狀態

setInterval(() => {
    const now = Date.now();
    for (const [stateKey, info] of pendingGoogleAuthStates.entries()) {
        if (!info || now > info.expiresAt) {
            pendingGoogleAuthStates.delete(stateKey);
        }
    }
}, 60 * 1000);

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let raw = "";
        req.on("data", (chunk) => { raw += chunk; });
        req.on("end", () => {
            if (!raw) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(raw));
            } catch (e) {
                reject(e);
            }
        });
        req.on("error", reject);
    });
}

function sendJsonResponse(res, statusCode, payload) {
    res.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization"
    });
    res.end(JSON.stringify(payload));
}

function postFormUrlEncoded(hostname, pathName, paramsObj) {
    return new Promise((resolve, reject) => {
        const bodyStr = new URLSearchParams(paramsObj).toString();
        const reqOptions = {
            hostname: hostname,
            path: pathName,
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "Content-Length": Buffer.byteLength(bodyStr)
            }
        };

        const tokenReq = https.request(reqOptions, (tokenRes) => {
            let raw = "";
            tokenRes.on("data", (chunk) => { raw += chunk; });
            tokenRes.on("end", () => {
                let parsed = null;
                if (raw) {
                    try { parsed = JSON.parse(raw); } catch (e) { parsed = raw; }
                }
                resolve({ statusCode: tokenRes.statusCode, body: parsed });
            });
        });

        tokenReq.on("error", reject);
        tokenReq.write(bodyStr);
        tokenReq.end();
    });
}

async function refreshGoogleAccessToken(refreshToken) {
    if (!refreshToken) {
        return { ok: false, statusCode: 400, message: "缺少 refreshToken" };
    }
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
        return { ok: false, statusCode: 500, message: "伺服器未設定 Google OAuth 憑證" };
    }

    const tokenResp = await postFormUrlEncoded("oauth2.googleapis.com", "/token", {
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        refresh_token: refreshToken,
        grant_type: "refresh_token"
    });

    if (tokenResp.statusCode !== 200 || !tokenResp.body || !tokenResp.body.access_token) {
        return {
            ok: false,
            statusCode: tokenResp.statusCode || 400,
            message: (tokenResp.body && tokenResp.body.error_description) ||
                     (tokenResp.body && tokenResp.body.error) ||
                     "刷新 access_token 失敗"
        };
    }

    return {
        ok: true,
        accessToken: tokenResp.body.access_token,
        expiresIn: tokenResp.body.expires_in || 3600
    };
}

function googleApiRequest(method, pathName, accessToken, jsonBody = null) {
    return new Promise((resolve, reject) => {
        const bodyStr = jsonBody ? JSON.stringify(jsonBody) : null;
        const headers = {
            "Authorization": "Bearer " + accessToken,
            "Accept": "application/json"
        };
        if (bodyStr !== null) {
            headers["Content-Type"] = "application/json; charset=utf-8";
            headers["Content-Length"] = Buffer.byteLength(bodyStr);
        }

        const reqOptions = {
            hostname: "tasks.googleapis.com",
            path: pathName,
            method: method,
            headers: headers
        };

        const apiReq = https.request(reqOptions, (apiRes) => {
            let raw = "";
            apiRes.on("data", (chunk) => { raw += chunk; });
            apiRes.on("end", () => {
                let parsed = null;
                if (raw) {
                    try { parsed = JSON.parse(raw); } catch (e) { parsed = raw; }
                }
                resolve({ statusCode: apiRes.statusCode || 500, body: parsed });
            });
        });

        apiReq.on("error", reject);
        if (bodyStr !== null) {
            apiReq.write(bodyStr);
        }
        apiReq.end();
    });
}

async function callGoogleTasksWithAutoRefresh(method, pathName, initialAccessToken, refreshToken, jsonBody = null) {
    let token = (initialAccessToken || "").trim();

    if (!token && refreshToken) {
        const refreshed = await refreshGoogleAccessToken(refreshToken);
        if (!refreshed.ok) {
            return { ok: false, statusCode: refreshed.statusCode || 401, error: refreshed.message };
        }
        token = refreshed.accessToken;
    }

    if (!token) {
        return { ok: false, statusCode: 401, error: "缺少 accessToken 或 refreshToken" };
    }

    let resp = await googleApiRequest(method, pathName, token, jsonBody);

    if (resp.statusCode === 401 && refreshToken) {
        const refreshed = await refreshGoogleAccessToken(refreshToken);
        if (refreshed.ok) {
            token = refreshed.accessToken;
            resp = await googleApiRequest(method, pathName, token, jsonBody);
        }
    }

    if (resp.statusCode < 200 || resp.statusCode >= 300) {
        const errMsg = (resp.body && resp.body.error && resp.body.error.message) ||
                       (typeof resp.body === "string" ? resp.body : "Google Tasks API 請求失敗");
        return { ok: false, statusCode: resp.statusCode, error: errMsg, raw: resp.body };
    }

    return { ok: true, statusCode: resp.statusCode, data: resp.body, accessToken: token };
}

function extractGoogleAuthFromReq(req, parsedUrl, body = null) {
    const authHeader = req.headers.authorization || req.headers.Authorization || "";
    let accessToken = "";
    if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
        accessToken = authHeader.slice(7).trim();
    }
    if (!accessToken && parsedUrl && parsedUrl.searchParams.get("accessToken")) {
        accessToken = String(parsedUrl.searchParams.get("accessToken")).trim();
    }
    if (!accessToken && body && body.accessToken) {
        accessToken = String(body.accessToken).trim();
    }

    let refreshToken = "";
    if (parsedUrl && parsedUrl.searchParams.get("refreshToken")) {
        refreshToken = String(parsedUrl.searchParams.get("refreshToken")).trim();
    }
    if (!refreshToken && body && body.refreshToken) {
        refreshToken = String(body.refreshToken).trim();
    }

    return { accessToken, refreshToken };
}

function fetchGoogleUserInfo(accessToken) {
    return new Promise((resolve) => {
        if (!accessToken) {
            resolve({});
            return;
        }
        const req = https.request({
            hostname: "www.googleapis.com",
            path: "/oauth2/v2/userinfo",
            method: "GET",
            headers: {
                "Authorization": "Bearer " + accessToken
            }
        }, (resp) => {
            let raw = "";
            resp.on("data", (chunk) => { raw += chunk; });
            resp.on("end", () => {
                try {
                    const parsed = raw ? JSON.parse(raw) : {};
                    resolve(parsed || {});
                } catch (e) {
                    resolve({});
                }
            });
        });
        req.on("error", () => resolve({}));
        req.end();
    });
}

// ==========================================
// 模擬外送訂單系統 & Tracking URL 引擎（貼近真實 Uber Eats 流程）
// ==========================================
const SIM_ORDERS_FILE = path.resolve(__dirname, 'sim_orders.json');
const simOrders = new Map(); // orderId -> orderObj

const ORDER_STAGES = [
    { status: 'ORDER_PLACED', label: '已送出訂單，等待餐廳接單', durationSec: 60, eta: 20, etaDecayMode: 'hold' },
    { status: 'PREPARING', label: '餐廳正在準備您的餐點', durationSec: 360, eta: 19, etaDecayMode: 'slow' },
    { status: 'COURIER_TO_STORE', label: '外送合作夥伴正前往餐廳', durationSec: 240, eta: 13, etaDecayMode: 'slow' },
    { status: 'PICKING_UP', label: '外送合作夥伴正在餐廳取餐', durationSec: 120, eta: 9, etaDecayMode: 'hold' },
    { status: 'EN_ROUTE_TO_DROPOFF', label: '外送合作夥伴正前往您的地點', durationSec: 420, eta: 7, etaDecayMode: 'steady' },
    { status: 'DELIVERED', label: '餐點已送達', durationSec: 0, eta: 0, etaDecayMode: 'none' }
];

function computeRealisticEta(order, nowMs) {
    const safeIdx = Math.max(0, Math.min(order.stageIndex || 0, ORDER_STAGES.length - 1));
    const stage = ORDER_STAGES[safeIdx];
    if (!stage || stage.status === 'DELIVERED' || stage.durationSec <= 0) {
        return 0;
    }

    const nextStage = ORDER_STAGES[safeIdx + 1];
    const startEta = typeof stage.eta === 'number' ? stage.eta : 0;
    const endEta = nextStage && typeof nextStage.eta === 'number' ? nextStage.eta : 0;

    if (!nextStage || endEta >= startEta) {
        return startEta;
    }

    const elapsedSec = ((nowMs - (order.stageStartedAt || nowMs)) / 1000) * (order.speedMultiplier || 1);
    const ratio = Math.max(0, Math.min(1, elapsedSec / stage.durationSec));

    let easedRatio = ratio;
    if (stage.etaDecayMode === 'hold') {
        easedRatio = ratio < 0.7 ? 0 : ((ratio - 0.7) / 0.3) * 0.25;
    } else if (stage.etaDecayMode === 'slow') {
        easedRatio = Math.pow(ratio, 1.45);
    } else {
        easedRatio = Math.pow(ratio, 0.85);
    }

    const calculated = Math.round(startEta - (startEta - endEta) * easedRatio);
    return Math.max(endEta, Math.min(startEta, calculated));
}

function loadSimOrders() {
    try {
        if (!fs.existsSync(SIM_ORDERS_FILE)) return;
        const raw = fs.readFileSync(SIM_ORDERS_FILE, 'utf8');
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
            for (let i = 0; i < arr.length; i++) {
                if (arr[i] && arr[i].id) {
                    simOrders.set(arr[i].id, arr[i]);
                }
            }
        }
    } catch (e) {
        console.error('[SimOrder] 載入 sim_orders.json 失敗:', e.message);
    }
}

function saveSimOrders() {
    try {
        const arr = Array.from(simOrders.values());
        fs.writeFileSync(SIM_ORDERS_FILE, JSON.stringify(arr, null, 2), 'utf8');
    } catch (e) {
        console.error('[SimOrder] 儲存 sim_orders.json 失敗:', e.message);
    }
}

loadSimOrders();

function buildSimTrackingUrl(req, orderId) {
    const forwardedProto = req.headers['x-forwarded-proto'];
    const proto = forwardedProto ? String(forwardedProto).split(',')[0].trim() : 'http';
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
    return `${proto}://${host}/track/${encodeURIComponent(orderId)}`;
}

function applyStageToOrder(order, stageIndex) {
    const safeIdx = Math.max(0, Math.min(stageIndex, ORDER_STAGES.length - 1));
    const stage = ORDER_STAGES[safeIdx];
    order.stageIndex = safeIdx;
    order.status = stage.status;
    order.statusCode = stage.status;
    order.statusLabel = stage.label;
    order.etaMinutes = stage.eta;
    order.stageStartedAt = Date.now();
    order.updatedAt = new Date().toISOString();
    if (stage.status === 'DELIVERED') {
        order.etaMinutes = 0;
        order.deliveredAt = order.updatedAt;
    }
}

function createSimOrder(payload, req) {
    const orderId = 'order_' + crypto.randomBytes(4).toString('hex');
    const nowIso = new Date().toISOString();
    const speedMultiplier = Number(payload && payload.speedMultiplier) > 0 ? Number(payload.speedMultiplier) : 1;

    const order = {
        id: orderId,
        trackingUrl: buildSimTrackingUrl(req, orderId),
        targetDashboard: (payload && payload.targetDashboard) ? String(payload.targetDashboard).trim() : '',
        merchantName: (payload && payload.merchantName) ? String(payload.merchantName) : '冠捷科技餐廳（中和總公司）',
        customerAddress: (payload && payload.customerAddress) ? String(payload.customerAddress) : '新北市中和區景平路摩天大樓99',
        items: Array.isArray(payload && payload.items) && payload.items.length > 0
            ? payload.items
            : [{ name: '冠捷吃到飽全餐', qty: 1 }],
        courierName: (payload && payload.courierName) ? String(payload.courierName) : '王小明',
        speedMultiplier: speedMultiplier,
        paused: Boolean(payload && payload.paused),
        stageIndex: 0,
        status: ORDER_STAGES[0].status,
        statusCode: ORDER_STAGES[0].status,
        statusLabel: ORDER_STAGES[0].label,
        etaMinutes: ORDER_STAGES[0].eta,
        stageStartedAt: Date.now(),
        createdAt: nowIso,
        updatedAt: nowIso,
        deliveredAt: null
    };

    simOrders.set(orderId, order);
    saveSimOrders();
    return order;
}

setInterval(() => {
    let changed = false;
    const now = Date.now();

    for (const order of simOrders.values()) {
        if (!order || order.paused) continue;
        const stage = ORDER_STAGES[order.stageIndex];
        if (!stage || stage.durationSec <= 0 || order.stageIndex >= ORDER_STAGES.length - 1) {
            continue;
        }

        const elapsedSec = ((now - (order.stageStartedAt || now)) / 1000) * (order.speedMultiplier || 1);
        const nextEta = computeRealisticEta(order, now);

        if (order.etaMinutes !== nextEta) {
            order.etaMinutes = nextEta;
            order.updatedAt = new Date().toISOString();
            changed = true;
        }

        if (elapsedSec >= stage.durationSec) {
            applyStageToOrder(order, order.stageIndex + 1);
            changed = true;
        }
    }

    if (changed) {
        saveSimOrders();
    }
}, 2000);

function escapeHtml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function renderTrackingHtml(order) {
    const safeId = String(order.id).replace(/[^a-zA-Z0-9_-]/g, '');
    const safeMerchant = escapeHtml(order.merchantName);
    const safeCourier = escapeHtml(order.courierName || '外送合作夥伴');
    const safeStatus = escapeHtml(order.statusCode || order.status);
    const safeLabel = escapeHtml(order.statusLabel);
    const safeEtaNum = Number(order.etaMinutes || 0);
    const safeEtaText = safeStatus === 'DELIVERED' ? '已送達' : ('預計 ' + safeEtaNum + ' 分鐘送達');

    return (
        '<!DOCTYPE html><html><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>外送追蹤 - ' + safeId + '</title>' +
        '<style>body{font-family:sans-serif;max-width:520px;margin:32px auto;padding:16px;background:#f7f8fa;color:#222}' +
        '.card{background:#fff;border-radius:12px;padding:20px;box-shadow:0 2px 8px rgba(0,0,0,0.08)}' +
        '.eta{font-size:26px;font-weight:bold;color:#06c167;margin:12px 0}' +
        '.badge{display:inline-block;padding:4px 10px;border-radius:999px;background:#eef6f0;color:#058a49;font-size:13px}' +
        '.meta{font-size:13px;color:#555;margin-top:8px}</style>' +
        '</head><body><div class="card">' +
        '<div class="badge" id="statusBadge" data-testid="order-status" data-status-code="' + safeStatus + '">' + safeLabel + ' (' + safeStatus + ')</div>' +
        '<h2 id="merchantName">' + safeMerchant + '</h2>' +
        '<div class="eta" data-testid="eta-string" data-eta-minutes="' + safeEtaNum + '">' + escapeHtml(safeEtaText) + '</div>' +
        '<p id="statusLabel">' + safeLabel + '</p>' +
        '<div class="meta">外送合作夥伴：<span id="courierName">' + safeCourier + '</span></div>' +
        '<p style="font-size:12px;color:#666">訂單編號：<span id="orderId">' + safeId + '</span></p>' +
        '</div><script>' +
        'setInterval(function () {' +
        '  var xhr = new XMLHttpRequest();' +
        '  xhr.open("GET", "/api/sim-orders/' + safeId + '", true);' +
        '  xhr.onreadystatechange = function () {' +
        '    if (xhr.readyState === 4 && xhr.status === 200) {' +
        '      var resJson = JSON.parse(xhr.responseText);' +
        '      if (resJson && resJson.ok && resJson.order) {' +
        '        var o = resJson.order;' +
        '        var code = o.statusCode || o.status || "";' +
        '        var etaMin = Number(o.etaMinutes || 0);' +
        '        var badgeEl = document.getElementById("statusBadge");' +
        '        var etaEl = document.querySelector("[data-testid=\\"eta-string\\"]");' +
        '        var labelEl = document.getElementById("statusLabel");' +
        '        if (badgeEl) {' +
        '          badgeEl.setAttribute("data-status-code", code);' +
        '          badgeEl.innerHTML = o.statusLabel + " (" + code + ")";' +
        '        }' +
        '        if (etaEl) {' +
        '          etaEl.setAttribute("data-eta-minutes", String(etaMin));' +
        '          etaEl.innerHTML = (code === "DELIVERED") ? "已送達" : ("預計 " + etaMin + " 分鐘送達");' +
        '        }' +
        '        if (labelEl) labelEl.innerHTML = o.statusLabel;' +
        '      }' +
        '    }' +
        '  };' +
        '  xhr.send();' +
        '}, 2000);' +
        '</script></body></html>'
    );
}

function findSimOrderByTrackingUrl(trackingUrl) {
    if (!trackingUrl) return null;
    for (const order of simOrders.values()) {
        if (order && order.trackingUrl === trackingUrl) {
            return order;
        }
    }
    const match = String(trackingUrl).match(/\/track\/([a-zA-Z0-9_-]+)/);
    if (match && simOrders.has(match[1])) {
        return simOrders.get(match[1]);
    }
    return null;
}

function handleSimOrderHttp(req, res, parsedUrl, urlPath) {
    if (req.method === 'POST' && urlPath === '/api/sim-orders') {
        readJsonBody(req).then((body) => {
            const order = createSimOrder(body, req);
            sendJsonResponse(res, 201, {
                ok: true,
                orderId: order.id,
                trackingUrl: order.trackingUrl,
                order: order
            });
        }).catch(() => {
            sendJsonResponse(res, 400, { ok: false, error: '無效的 JSON 請求內容' });
        });
        return true;
    }

    if (req.method === 'GET' && urlPath === '/api/sim-orders') {
        sendJsonResponse(res, 200, {
            ok: true,
            orders: Array.from(simOrders.values())
        });
        return true;
    }

    if ((req.method === 'DELETE' || req.method === 'POST') && urlPath === '/api/sim-orders/cleanup') {
        let removedCount = 0;
        let keptCount = 0;
        simOrders.forEach(function (order, orderId) {
            if (!order) return;
            const code = String(order.statusCode || order.status || '').toUpperCase();
            if (code === 'DELIVERED' || code === 'CANCELLED') {
                simOrders.delete(orderId);
                removedCount++;
            } else {
                keptCount++;
            }
        });
        saveSimOrders();
        sendJsonResponse(res, 200, {
            ok: true,
            removedCount: removedCount,
            remainingCount: keptCount
        });
        return true;
    }

    const apiMatch = urlPath.match(/^\/api\/sim-orders\/([a-zA-Z0-9_-]+)$/);
    if (apiMatch) {
        const orderId = apiMatch[1];
        const order = simOrders.get(orderId);
        if (!order) {
            sendJsonResponse(res, 404, { ok: false, error: '找不到該模擬訂單' });
            return true;
        }

        if (req.method === 'GET') {
            sendJsonResponse(res, 200, { ok: true, order: order });
            return true;
        }

        if (req.method === 'POST') {
            readJsonBody(req).then((body) => {
                if (typeof body.paused === 'boolean') {
                    order.paused = body.paused;
                }
                if (typeof body.speedMultiplier === 'number' && body.speedMultiplier > 0) {
                    order.speedMultiplier = body.speedMultiplier;
                }
                if (typeof body.etaMinutes === 'number') {
                    order.etaMinutes = body.etaMinutes;
                }
                if (body.cancel === true || String(body.status || '').toUpperCase() === 'CANCELLED') {
                    order.status = 'CANCELLED';
                    order.statusCode = 'CANCELLED';
                    order.statusLabel = '訂單已取消';
                    order.etaMinutes = 0;
                    order.paused = true;

                    const cancelPayload = {
                        success: true,
                        orderId: order.id,
                        merchantName: order.merchantName || '',
                        status: '訂單已取消 (CANCELLED)',
                        statusCode: 'CANCELLED',
                        eta: '已取消',
                        etaMinutes: 0,
                        trackingUrl: order.trackingUrl || ''
                    };

                    const targetDashSet = new Set();
                    if (order.targetDashboard) {
                        targetDashSet.add(String(order.targetDashboard).trim());
                    }
                    for (const [dashKey, roomMap] of activeTrackingSessions.entries()) {
                        if (roomMap && order.trackingUrl && roomMap.has(order.trackingUrl)) {
                            targetDashSet.add(dashKey);
                            stopUberTrackingSession(dashKey, order.trackingUrl, '訂單已取消，已停止該單輪詢');
                        }
                    }

                    for (const dashKey of targetDashSet) {
                        const tvSockets = dashboardRooms.get(dashKey);
                        if (tvSockets) {
                            for (const s of tvSockets) {
                                if (!s.destroyed) {
                                    sendWs(s, {
                                        type: 'uber_delivery_status_update',
                                        data: cancelPayload
                                    });
                                }
                            }
                        }
                        broadcastAdminLog(`[Uber 取消] ${order.id} 訂單已取消並推播至 TV`, dashKey);
                    }
                } else if (body.status) {
                    const idx = ORDER_STAGES.findIndex((s) => s.status === body.status);
                    if (idx !== -1) {
                        applyStageToOrder(order, idx);
                    }
                } else if (body.nextStage === true) {
                    applyStageToOrder(order, order.stageIndex + 1);
                }
                order.updatedAt = new Date().toISOString();
                saveSimOrders();
                sendJsonResponse(res, 200, { ok: true, order: order });
            }).catch(() => {
                sendJsonResponse(res, 400, { ok: false, error: '無效的 JSON 請求內容' });
            });
            return true;
        }
    }

    const trackMatch = urlPath.match(/^\/track\/([a-zA-Z0-9_-]+)$/);
    if (req.method === 'GET' && trackMatch) {
        const orderId = trackMatch[1];
        const order = simOrders.get(orderId);
        if (!order) {
            res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<h3>找不到此追蹤訂單，可能尚未建立或已失效。</h3>');
            return true;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderTrackingHtml(order));
        return true;
    }
    return false;
}

// ==========================================
// Google Tasks REST API 處理函式
// ==========================================
function broadcastGoogleTasksUpdate(dashboardId, actionType, tasklistId, payloadData) {
    const dashKey = (dashboardId || '').trim();
    if (!dashKey) return;

    const wsMsg = {
        type: 'google_tasks_updated',
        dashboardId: dashKey,
        action: actionType,
        tasklistId: tasklistId || '@default',
        data: payloadData || null,
        timestamp: new Date().toISOString()
    };

    const tvSockets = dashboardRooms.get(dashKey);
    if (tvSockets) {
        for (const s of tvSockets) {
            if (!s.destroyed) {
                sendWs(s, wsMsg);
            }
        }
    }

    for (const phoneSock of activePhoneSockets) {
        if (!phoneSock.destroyed && phoneSock.boundDashboardId === dashKey) {
            sendWs(phoneSock, wsMsg);
        }
    }
}

function handleGoogleTasksHttp(req, res, parsedUrl, urlPath) {
    // 1. 取得 Task Lists: GET /api/google/tasks/lists
    if (req.method === 'GET' && urlPath === '/api/google/tasks/lists') {
        (async () => {
            const { accessToken, refreshToken } = extractGoogleAuthFromReq(req, parsedUrl);
            const maxResults = parsedUrl.searchParams.get('maxResults') || '50';
            const apiPath = `/tasks/v1/users/@me/lists?maxResults=${encodeURIComponent(maxResults)}`;

            const result = await callGoogleTasksWithAutoRefresh('GET', apiPath, accessToken, refreshToken);
            if (!result.ok) {
                sendJsonResponse(res, result.statusCode || 500, {
                    success: false,
                    message: result.error
                });
                return;
            }

            const items = (result.data && Array.isArray(result.data.items)) ? result.data.items : [];
            sendJsonResponse(res, 200, {
                success: true,
                taskLists: items,
                accessToken: result.accessToken
            });
        })();
        return true;
    }

    // 2. 取得 Tasks 列表: GET /api/google/tasks
    if (req.method === 'GET' && urlPath === '/api/google/tasks') {
        (async () => {
            const { accessToken, refreshToken } = extractGoogleAuthFromReq(req, parsedUrl);
            const tasklistId = (parsedUrl.searchParams.get('tasklist') || '@default').trim();
            const showCompleted = parsedUrl.searchParams.get('showCompleted') === 'true';
            const showHidden = parsedUrl.searchParams.get('showHidden') === 'true';
            const maxResults = parsedUrl.searchParams.get('maxResults') || '50';

            const qs = new URLSearchParams({
                showCompleted: showCompleted ? 'true' : 'false',
                showHidden: showHidden ? 'true' : 'false',
                maxResults: String(maxResults)
            });

            const apiPath = `/tasks/v1/lists/${encodeURIComponent(tasklistId)}/tasks?${qs.toString()}`;
            const result = await callGoogleTasksWithAutoRefresh('GET', apiPath, accessToken, refreshToken);
            if (!result.ok) {
                sendJsonResponse(res, result.statusCode || 500, {
                    success: false,
                    message: result.error
                });
                return;
            }

            const tasks = (result.data && Array.isArray(result.data.items)) ? result.data.items : [];
            sendJsonResponse(res, 200, {
                success: true,
                tasklistId: tasklistId,
                tasks: tasks,
                accessToken: result.accessToken
            });
        })();
        return true;
    }

    // 3. 新增 Task: POST /api/google/tasks
    if (req.method === 'POST' && urlPath === '/api/google/tasks') {
        (async () => {
            try {
                const body = await readJsonBody(req);
                const { accessToken, refreshToken } = extractGoogleAuthFromReq(req, parsedUrl, body);
                const tasklistId = (body.tasklistId || parsedUrl.searchParams.get('tasklist') || '@default').trim();
                const title = body.title ? String(body.title).trim() : '';

                if (!title) {
                    sendJsonResponse(res, 400, { success: false, message: '缺少待辦標題 title' });
                    return;
                }

                const taskPayload = {
                    title: title,
                    status: body.status === 'completed' ? 'completed' : 'needsAction'
                };
                if (typeof body.notes === 'string') {
                    taskPayload.notes = body.notes;
                }
                if (body.due) {
                    taskPayload.due = String(body.due);
                }

                const apiPath = `/tasks/v1/lists/${encodeURIComponent(tasklistId)}/tasks`;
                const result = await callGoogleTasksWithAutoRefresh('POST', apiPath, accessToken, refreshToken, taskPayload);
                if (!result.ok) {
                    sendJsonResponse(res, result.statusCode || 500, {
                        success: false,
                        message: result.error
                    });
                    return;
                }

                const dashboardId = body.dashboardId ? String(body.dashboardId).trim() : '';
                if (dashboardId) {
                    broadcastGoogleTasksUpdate(dashboardId, 'created', tasklistId, result.data);
                }

                sendJsonResponse(res, 201, {
                    success: true,
                    tasklistId: tasklistId,
                    task: result.data,
                    accessToken: result.accessToken
                });
            } catch (err) {
                sendJsonResponse(res, 400, { success: false, message: '無效的 JSON 請求內容' });
            }
        })();
        return true;
    }

    // 4. 更新或刪除單一 Task: PATCH / DELETE /api/google/tasks/:taskId
    const taskMatch = urlPath.match(/^\/api\/google\/tasks\/([a-zA-Z0-9_.-]+)$/);
    if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);

        if (req.method === 'PATCH') {
            (async () => {
                try {
                    const body = await readJsonBody(req);
                    const { accessToken, refreshToken } = extractGoogleAuthFromReq(req, parsedUrl, body);
                    const tasklistId = (body.tasklistId || parsedUrl.searchParams.get('tasklist') || '@default').trim();

                    const patchPayload = {};
                    if (typeof body.title === 'string') patchPayload.title = body.title.trim();
                    if (typeof body.notes === 'string') patchPayload.notes = body.notes;
                    if (body.due !== undefined) patchPayload.due = body.due ? String(body.due) : null;
                    if (body.status === 'completed' || body.status === 'needsAction') {
                        patchPayload.status = body.status;
                        if (body.status === 'completed') {
                            patchPayload.completed = new Date().toISOString();
                        } else {
                            patchPayload.completed = null;
                        }
                    }

                    const apiPath = `/tasks/v1/lists/${encodeURIComponent(tasklistId)}/tasks/${encodeURIComponent(taskId)}`;
                    const result = await callGoogleTasksWithAutoRefresh('PATCH', apiPath, accessToken, refreshToken, patchPayload);
                    if (!result.ok) {
                        sendJsonResponse(res, result.statusCode || 500, {
                            success: false,
                            message: result.error
                        });
                        return;
                    }

                    const dashboardId = body.dashboardId ? String(body.dashboardId).trim() : '';
                    if (dashboardId) {
                        broadcastGoogleTasksUpdate(dashboardId, 'updated', tasklistId, result.data);
                    }

                    sendJsonResponse(res, 200, {
                        success: true,
                        tasklistId: tasklistId,
                        task: result.data,
                        accessToken: result.accessToken
                    });
                } catch (err) {
                    sendJsonResponse(res, 400, { success: false, message: '無效的 JSON 請求內容' });
                }
            })();
            return true;
        }

        if (req.method === 'DELETE') {
            (async () => {
                try {
                    let body = {};
                    try { body = await readJsonBody(req); } catch (e) { body = {}; }
                    const { accessToken, refreshToken } = extractGoogleAuthFromReq(req, parsedUrl, body);
                    const tasklistId = (body.tasklistId || parsedUrl.searchParams.get('tasklist') || '@default').trim();

                    const apiPath = `/tasks/v1/lists/${encodeURIComponent(tasklistId)}/tasks/${encodeURIComponent(taskId)}`;
                    const result = await callGoogleTasksWithAutoRefresh('DELETE', apiPath, accessToken, refreshToken);
                    if (!result.ok) {
                        sendJsonResponse(res, result.statusCode || 500, {
                            success: false,
                            message: result.error
                        });
                        return;
                    }

                    const dashboardId = (body.dashboardId || parsedUrl.searchParams.get('dashboardId') || '').trim();
                    if (dashboardId) {
                        broadcastGoogleTasksUpdate(dashboardId, 'deleted', tasklistId, { id: taskId });
                    }

                    sendJsonResponse(res, 200, {
                        success: true,
                        tasklistId: tasklistId,
                        deletedTaskId: taskId,
                        accessToken: result.accessToken
                    });
                } catch (err) {
                    sendJsonResponse(res, 500, { success: false, message: '刪除 Google Task 失敗' });
                }
            })();
            return true;
        }
    }

    return false;
}

const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    // 0. Home Page
    if (req.url === '/' || req.url === '') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`
            <!DOCTYPE html>
            <html lang="en">
            <head>
                <meta charset="UTF-8" name="google-site-verification" content="flsDI0E7OaK78CuE5To__p4DB5PIOSoBavge9ovTlWg" />
                <title>家庭生活小助手 - Internal Schedule Sync</title>
            </head>
            <body style="font-family: sans-serif; max-width: 700px; margin: 40px auto; line-height: 1.6;">
                <h1>家庭生活小助手</h1>
                <p>This internal web application connects with Google Calendar and Google Tasks to help team members synchronize and manage schedules efficiently on smart displays.</p>
                <p>Please initiate Google Account linking from your authorized client device.</p>
                <hr style="margin-top: 40px;">
                <footer>
                <a href="/privacy">Privacy Policy</a> | <a href="/terms">Terms of Service</a>
                </footer>
            </body>
            </html>
        `);
        return;
    }
    // 1. Privacy Policy Page
    if (req.url === '/privacy') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <!DOCTYPE html>
        <html lang="en">
        <head><meta charset="UTF-8"><title>Privacy Policy</title></head>
        <body style="font-family: sans-serif; max-width: 700px; margin: 40px auto; line-height: 1.6;">
          <h1>Privacy Policy</h1>
          <p>This application is intended for internal company use only. We use Google OAuth to access your basic profile information (name, email address, and profile picture) solely for user authentication and access control.</p>
          <p>We do not sell, rent, or share your personal information with any third parties. You may revoke this application's access at any time through your Google Account security settings.</p>
          <p>Contact Email: jacky.leevis@gmail.com</p>
        </body>
        </html>
      `);
      return;
    }
    // 2. Terms of Service Page
    if (req.url === '/terms') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`
        <!DOCTYPE html>
        <html lang="en">
        <head><meta charset="UTF-8"><title>Terms of Service</title></head>
        <body style="font-family: sans-serif; max-width: 700px; margin: 40px auto; line-height: 1.6;">
          <h1>Terms of Service</h1>
          <p>This system is restricted to authorized internal company personnel only. By accessing or using this application, you agree to comply with company security policies and applicable usage guidelines.</p>
          <p>This service is provided "as is," and the administrator reserves the right to modify or terminate access at any time.</p>
        </body>
        </html>
      `);
      return;
    }

    if (req.url === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
    }
    const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
    let urlPath = req.url.split('?')[0].toLowerCase();
    let tokenKey = parsedUrl.searchParams.get('key');

    if (req.method === 'OPTIONS') {
        if (urlPath === "/api/google/refresh-token") {
            res.writeHead(204, {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "POST, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type"
            });
        } else {
            res.writeHead(204);
        }
        res.end();
        return;
    }
    if (req.method === "POST" && urlPath === "/api/google/refresh-token") {
        (async () => {
            try {
                const body = await readJsonBody(req);
                const refreshToken = body && body.refreshToken ? String(body.refreshToken).trim() : "";
                if (!refreshToken) {
                    sendJsonResponse(res, 400, { success: false, message: "缺少 refreshToken" });
                    return;
                }

                const refreshed = await refreshGoogleAccessToken(refreshToken);
                if (!refreshed.ok) {
                    sendJsonResponse(res, refreshed.statusCode || 400, {
                        success: false,
                        message: refreshed.message
                    });
                    return;
                }

                sendJsonResponse(res, 200, {
                    success: true,
                    accessToken: refreshed.accessToken,
                    expiresIn: refreshed.expiresIn
                });
            } catch (err) {
                console.error("[Google OAuth] refresh-token 例外:", err);
                sendJsonResponse(res, 500, { success: false, message: "刷新 Token 發生網路或系統錯誤" });
            }
        })();
        return;
    }
    if (handleGoogleTasksHttp(req, res, parsedUrl, urlPath)) {
        return;
    }
    if (handleSimOrderHttp(req, res, parsedUrl, urlPath)) {
        return;
    }
    // WhatsApp Cloud API Webhook 驗證 (GET)
    if (req.method === 'GET' && urlPath === '/webhook/whatsapp') {
        const mode = parsedUrl.searchParams.get('hub.mode');
        const verifyToken = parsedUrl.searchParams.get('hub.verify_token');
        const challenge = parsedUrl.searchParams.get('hub.challenge');

        if (mode === 'subscribe' && WA_VERIFY_TOKEN && verifyToken === WA_VERIFY_TOKEN) {
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(challenge || '');
        } else {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Forbidden');
        }
        return;
    }
    // wechat
    if (req.method === 'GET' && urlPath === '/webhook/wechat') {
        const signature = parsedUrl.searchParams.get('signature');
        const timestamp = parsedUrl.searchParams.get('timestamp');
        const nonce = parsedUrl.searchParams.get('nonce');
        const echostr = parsedUrl.searchParams.get('echostr');

        if (verifyWeChatSignature(signature, timestamp, nonce, WX_TOKEN)) {
            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(echostr || '');
        } else {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Forbidden');
        }
        return;
    }
    // 微信公眾號 Webhook 接收訊息 (POST)
    if (req.method === 'POST' && urlPath === '/webhook/wechat') {
        (async () => {
            try {
                const signature = parsedUrl.searchParams.get('signature');
                const timestamp = parsedUrl.searchParams.get('timestamp');
                const nonce = parsedUrl.searchParams.get('nonce');
                const rawBuf = await readRawBodyBuffer(req);

                if (!verifyWeChatSignature(signature, timestamp, nonce, WX_TOKEN)) {
                    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Invalid signature');
                    return;
                }

                const xmlStr = rawBuf.toString('utf8');
                const msgType = extractXmlTag(xmlStr, 'MsgType').toLowerCase();
                const fromOpenId = extractXmlTag(xmlStr, 'FromUserName');
                const toDeveloperId = extractXmlTag(xmlStr, 'ToUserName');
                const msgId = extractXmlTag(xmlStr, 'MsgId');
                const createTimeSec = Number(extractXmlTag(xmlStr, 'CreateTime'));

                const replyXml = (textContent) => {
                    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
                    res.end(buildWeChatTextXml(fromOpenId, toDeveloperId, textContent));
                };

                const replySuccessEmpty = () => {
                    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('success');
                };

                if (!fromOpenId) {
                    replySuccessEmpty();
                    return;
                }

                const dedupKey = msgId ? ('wx_' + msgId) : '';
                if (dedupKey && isDuplicateLineEvent(dedupKey)) {
                    replySuccessEmpty();
                    return;
                }

                if (msgType === 'event') {
                    const eventName = extractXmlTag(xmlStr, 'Event').toLowerCase();
                    if (eventName === 'subscribe') {
                        replyXml(
                            '歡迎使用 TV Notes 微信推播！\n' +
                            '1. 綁定房號：/tpvbd <房號> <稱號>\n' +
                            '2. 查詢狀態：/tpvsts\n' +
                            '3. 解除綁定：/tpvubd\n' +
                            '4. 傳送留言：' + (TVNOTE_PREFIXES[0] || '/tpvnote') + ' 你的訊息'
                        );
                        return;
                    }
                    replySuccessEmpty();
                    return;
                }

                let rawText = '';
                if (msgType === 'text') {
                    rawText = extractXmlTag(xmlStr, 'Content');
                } else if (msgType === 'image') {
                    rawText = '[圖片]';
                } else if (msgType === 'voice') {
                    rawText = '[語音]';
                } else if (msgType === 'video') {
                    rawText = '[影片]';
                } else if (msgType === 'location') {
                    rawText = '[位置]';
                } else {
                    rawText = '[' + (msgType || '訊息') + ']';
                }

                if (!rawText) {
                    replySuccessEmpty();
                    return;
                }

                const bindKey = 'wx:' + fromOpenId;

                if (msgType === 'text') {
                    const bindMatch = rawText.match(/^\/tpvbd\s+([A-Za-z0-9_-]+)(?:\s+(.+))?\s*$/i);
                    const isUnbind = /^\/tpvubd\s*$/i.test(rawText);
                    const isStatus = /^\/tpvsts\s*$/i.test(rawText);
                    const isTVmessage = TV_MESSAGE_PREFIX_REGEX ? TV_MESSAGE_PREFIX_REGEX.test(rawText) : false;

                    if (bindMatch) {
                        const newDashId = bindMatch[1].trim();
                        const customName = bindMatch[2] ? bindMatch[2].trim() : '';
                        if (!customName) {
                            replyXml(
                                '請輸入完整綁定指令（需包含房號與稱號），目前尚未綁定：\n' +
                                '/tpvbd <房號> <稱號>\n' +
                                '範例：/tpvbd dash-JKY2026MT9620c 爸爸'
                            );
                            return;
                        }
                        lineBindings.set(bindKey, {
                            targetDashboard: newDashId,
                            boundBy: fromOpenId,
                            senderName: customName,
                            updatedAt: new Date().toISOString()
                        });
                        saveLineBindings();
                        console.log('[WeChat 綁定] ' + bindKey + ' -> ' + newDashId + (customName ? ' (' + customName + ')' : ''));
                        broadcastAdminLog('[WeChat 綁定] 已將來源 [' + bindKey + '] 綁定至房號 [' + newDashId + ']', newDashId);
                        replyXml(
                            '已綁定至 Dashboard：' + newDashId +
                            (customName ? '\n顯示名稱：' + customName : '')
                        );
                        return;
                    }

                    if (isUnbind) {
                        if (lineBindings.has(bindKey)) {
                            lineBindings.delete(bindKey);
                            saveLineBindings();
                        }
                        const fallbackDash = resolveDashboardByBindingKey(bindKey);
                        broadcastAdminLog('[WeChat 綁定] 已解除來源 [' + bindKey + '] 動態綁定，目前預設為 [' + fallbackDash + ']', fallbackDash);
                        replyXml('已解除動態綁定，目前預設房號為：' + fallbackDash);
                        return;
                    }

                    if (isStatus) {
                        const currentDash = resolveDashboardByBindingKey(bindKey);
                        const isOnline = dashboardRooms.has(currentDash) && dashboardRooms.get(currentDash).size > 0;
                        replyXml(
                            '來源 ID：' + bindKey + '\n' +
                            '目前房號：' + currentDash + '\n' +
                            'TV 連線狀態：' + (isOnline ? '在線' : '離線')
                        );
                        return;
                    }

                    if (!isTVmessage) {
                        replyXml(
                            '傳送訊息範例:\n' +
                            (TVNOTE_PREFIXES[0] || '/tpvnote') + ' yourMessage'
                        );
                        return;
                    }
                }

                const cleanNoteText = (msgType === 'text')
                    ? stripLineNotePrefix(rawText)
                    : rawText;

                if (!cleanNoteText) {
                    replySuccessEmpty();
                    return;
                }

                const targetDash = resolveDashboardByBindingKey(bindKey);
                const bindingInfo = lineBindings.get(bindKey);
                const customName = (bindingInfo && bindingInfo.senderName) ? String(bindingInfo.senderName).trim() : '';
                const senderName = (customName || '微信留言') + ' (WX)';
                const tvPacket = {
                    type: 'message',
                    targetDashboard: targetDash,
                    id: 'wx-' + (msgId || Date.now()),
                    deviceId: 'WECHAT_BOT',
                    senderName: senderName,
                    text: cleanNoteText,
                    timestamp: createTimeSec
                        ? new Date(createTimeSec * 1000).toISOString()
                        : new Date().toISOString()
                };

                const deliveredToTv = forwardLineNoteToDashboard(targetDash, tvPacket);
                if (!deliveredToTv) {
                    replyXml(`⚠️ 目標 TV [${targetDash}] 目前不在線上，留言尚未即時顯示在電視上。`);
                } else {
                    replySuccessEmpty();
                }
            } catch (err) {
                console.error('[WeChat Webhook] 處理例外:', err);
                if (!res.headersSent) {
                    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Bad Request');
                }
            }
        })();
        return;
    }
    // WhatsApp Cloud API Webhook 接收訊息 (POST)
    if (req.method === 'POST' && urlPath === '/webhook/whatsapp') {
        (async () => {
            try {
                console.log("received whatsapp message");
                const rawBuf = await readRawBodyBuffer(req);
                const sig = req.headers['x-hub-signature-256'];

                if (!verifyWhatsAppSignature(rawBuf, sig, WA_APP_SECRET)) {
                    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Invalid signature');
                    return;
                }

                res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('EVENT_RECEIVED');

                const bodyObj = JSON.parse(rawBuf.toString('utf8'));
                const entries = Array.isArray(bodyObj && bodyObj.entry) ? bodyObj.entry : [];

                for (let eIdx = 0; eIdx < entries.length; eIdx++) {
                    const entry = entries[eIdx];
                    const changes = Array.isArray(entry && entry.changes) ? entry.changes : [];

                    for (let cIdx = 0; cIdx < changes.length; cIdx++) {
                        const value = changes[cIdx] && changes[cIdx].value;
                        if (!value || !Array.isArray(value.messages)) continue;

                        const contactMap = new Map();
                        if (Array.isArray(value.contacts)) {
                            for (let k = 0; k < value.contacts.length; k++) {
                                const cItem = value.contacts[k];
                                if (cItem && cItem.wa_id) {
                                    contactMap.set(String(cItem.wa_id), (cItem.profile && cItem.profile.name) || '');
                                }
                            }
                        }

                        for (let mIdx = 0; mIdx < value.messages.length; mIdx++) {
                            const msg = value.messages[mIdx];
                            if (!msg || !msg.from) continue;

                            const dedupKey = msg.id ? ('wa_' + msg.id) : '';
                            if (isDuplicateLineEvent(dedupKey)) continue;

                            const fromWaId = String(msg.from).trim();
                            const bindKey = 'wa:' + fromWaId;
                            const rawText = formatWhatsAppMessageText(msg);
                            if (!rawText) continue;

                            if (msg.type === 'text') {
                                const bindMatch = rawText.match(/^\/tpvbd\s+([A-Za-z0-9_-]+)\s*$/i);
                                const isUnbind = /^\/tpvubd\s*$/i.test(rawText);
                                const isStatus = /^\/tpvsts\s*$/i.test(rawText);
                                const isTVmessage = TV_MESSAGE_PREFIX_REGEX ? TV_MESSAGE_PREFIX_REGEX.test(rawText) : false;

                                if (bindMatch) {
                                    const newDashId = bindMatch[1].trim();
                                    lineBindings.set(bindKey, {
                                        targetDashboard: newDashId,
                                        boundBy: fromWaId,
                                        updatedAt: new Date().toISOString()
                                    });
                                    saveLineBindings();
                                    console.log(`[WhatsApp 綁定] ${bindKey} -> ${newDashId}`);
                                    broadcastAdminLog(`[WhatsApp 綁定] 已將來源 [${bindKey}] 綁定至房號 [${newDashId}]`, newDashId);
                                    sendWhatsAppTextReply(fromWaId, `已綁定至 Dashboard：${newDashId}`);
                                    continue;
                                }

                                if (isUnbind) {
                                    if (lineBindings.has(bindKey)) {
                                        lineBindings.delete(bindKey);
                                        saveLineBindings();
                                    }
                                    const fallbackDash = resolveDashboardByBindingKey(bindKey);
                                    broadcastAdminLog(`[WhatsApp 綁定] 已解除來源 [${bindKey}] 動態綁定，目前預設為 [${fallbackDash}]`, fallbackDash);
                                    sendWhatsAppTextReply(fromWaId, `已解除動態綁定，目前預設房號為：${fallbackDash}`);
                                    continue;
                                }

                                if (isStatus) {
                                    const currentDash = resolveDashboardByBindingKey(bindKey);
                                    const isOnline = dashboardRooms.has(currentDash) && dashboardRooms.get(currentDash).size > 0;
                                    sendWhatsAppTextReply(
                                        fromWaId,
                                        `來源 ID：${bindKey}\n目前房號：${currentDash}\nTV 連線狀態：${isOnline ? '在線' : '離線'}`
                                    );
                                    continue;
                                }

                                if (!isTVmessage) {
                                    sendWhatsAppTextReply(
                                        fromWaId,
                                        `傳送訊息範例:\n${TVNOTE_PREFIXES[0] || '/tpvnote'} yourMessage`
                                    );
                                    continue;
                                }
                            }

                            const cleanNoteText = (msg.type === 'text')
                                ? stripLineNotePrefix(rawText)
                                : rawText;

                            if (!cleanNoteText) continue;

                            const targetDash = resolveDashboardByBindingKey(bindKey);
                            const profileName = contactMap.get(fromWaId) || '';
                            const senderName = profileName ? `${profileName} (WA)` : fromWaId;

                            const tvPacket = {
                                type: 'message',
                                targetDashboard: targetDash,
                                id: 'wa-' + (msg.id || Date.now()),
                                deviceId: 'WHATSAPP_BOT',
                                senderName: senderName,
                                text: cleanNoteText,
                                timestamp: msg.timestamp
                                    ? new Date(Number(msg.timestamp) * 1000).toISOString()
                                    : new Date().toISOString()
                            };

                            const deliveredToTv = forwardLineNoteToDashboard(targetDash, tvPacket);
                            if (!deliveredToTv) {
                                sendWhatsAppTextReply(
                                    fromWaId,
                                    `⚠️ 目標 TV [${targetDash}] 目前不在線上，留言尚未即時顯示在電視上。`
                                );
                            }
                        }
                    }
                }
            } catch (err) {
                console.error('[WhatsApp Webhook] 處理例外:', err);
                if (!res.headersSent) {
                    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Bad Request');
                }
            }
        })();
        return;
    }
    // LINE Webhook接收訊息
    if (req.method === 'POST' && urlPath === '/webhook/line') {
        (async () => {
            try {
                const rawBuf = await readRawBodyBuffer(req);
                const sig = req.headers['x-line-signature'];

                if (!verifyLineSignature(rawBuf, sig, LINE_CHANNEL_SECRET)) {
                    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Invalid signature');
                    return;
                }

                // 驗簽成功後立刻回 200，避免 LINE Webhook 逾時重送
                res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('OK');

                const bodyObj = JSON.parse(rawBuf.toString('utf8'));
                const events = Array.isArray(bodyObj && bodyObj.events) ? bodyObj.events : [];

                for (let i = 0; i < events.length; i++) {
                    const ev = events[i];
                    if (!ev || ev.type !== 'message') continue;

                    const dedupKey = ev.webhookEventId || (ev.message && ev.message.id) || '';
                    if (isDuplicateLineEvent(dedupKey)) continue;

                    const noteText = formatLineMessageText(ev.message);
                    if (!noteText) continue; 
                    
                    const src = ev.source || {};
                    const routeKey = src.groupId || src.roomId || src.userId || '';
                    // 處理文字綁定指令：/tpvbd <dashboardId>、/tpvubd、/tpvsts
                    // 發送訊息到 TV 前綴：見 TVNOTE_PREFIXES（目前為 /tpvnote）
                    if (ev.message && ev.message.type === 'text') {
                        const rawText = noteText;
                        const bindMatch = rawText.match(/^\/tpvbd\s+([A-Za-z0-9_-]+)\s*$/i);
                        const isUnbind = /^\/tpvubd\s*$/i.test(rawText);
                        const isStatus = /^\/tpvsts\s*$/i.test(rawText);
                        const isTVmessage = TV_MESSAGE_PREFIX_REGEX ? TV_MESSAGE_PREFIX_REGEX.test(rawText) : false;

                        if (bindMatch) {
                            if (!routeKey) {
                                replyLineMessage(ev.replyToken, '無法取得目前聊天室或帳號 ID，綁定失敗。');
                                continue;
                            }
                            const newDashId = bindMatch[1].trim();
                            lineBindings.set(routeKey, {
                                targetDashboard: newDashId,
                                boundBy: src.userId || '',
                                updatedAt: new Date().toISOString()
                            });
                            saveLineBindings();
                            console.log(`[LINE 綁定] ${routeKey} -> ${newDashId}`);
                            broadcastAdminLog(`[LINE 綁定] 已將來源 [${routeKey}] 綁定至房號 [${newDashId}]`, newDashId);
                            replyLineMessage(ev.replyToken, `已綁定至 Dashboard：${newDashId}`);
                            continue;
                        }

                        if (isUnbind) {
                            if (routeKey && lineBindings.has(routeKey)) {
                                lineBindings.delete(routeKey);
                                saveLineBindings();
                            }
                            const fallbackDash = resolveLineTargetDashboard(src);
                            broadcastAdminLog(`[LINE 綁定] 已解除來源 [${routeKey}] 動態綁定，目前預設為 [${fallbackDash}]`, fallbackDash);
                            replyLineMessage(ev.replyToken, `已解除動態綁定，目前預設房號為：${fallbackDash}`);
                            continue;
                        }

                        if (isStatus) {
                            const currentDash = resolveLineTargetDashboard(src);
                            const isOnline = dashboardRooms.has(currentDash) && dashboardRooms.get(currentDash).size > 0;
                            replyLineMessage(
                                ev.replyToken,
                                `來源 ID：${routeKey || '未知'}\n目前房號：${currentDash}\nTV 連線狀態：${isOnline ? '在線' : '離線'}`
                            );
                            continue;
                        }

                        if (!isTVmessage) {
                            replyLineMessage(
                                ev.replyToken,
                                `傳送訊息範例:\n${TVNOTE_PREFIXES[0] || '/tpvnote'} yourMessage`
                            );
                            continue;
                        }
                    }

                    const targetDash = resolveLineTargetDashboard(src);
                    const senderName = await fetchLineDisplayName(src.userId);

                    const cleanNoteText = (ev.message && ev.message.type === 'text')
                        ? stripLineNotePrefix(noteText)
                        : noteText;

                    if (!cleanNoteText) continue;
                    const tsMs = Number(ev.timestamp);
                    const tvPacket = {
                        type: 'message',
                        targetDashboard: targetDash,
                        id: 'line-' + ((ev.message && ev.message.id) || Date.now()),
                        deviceId: 'LINE_BOT',
                        senderName: `${senderName}(LINE)`,
                        text: cleanNoteText,
                        timestamp: Number.isFinite(tsMs) && tsMs > 0 ? new Date(tsMs).toISOString() : new Date().toISOString()
                    };

                    const deliveredToTv = forwardLineNoteToDashboard(targetDash, tvPacket);
                    if (!deliveredToTv) {
                        replyLineMessage(
                            ev.replyToken,
                            `⚠️ 目標 TV [${targetDash}] 目前不在線上，留言尚未即時顯示在電視上。`
                        );
                    }
                }
            } catch (err) {
                console.error('[LINE Webhook] 處理例外:', err);
                if (!res.headersSent) {
                    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
                    res.end('Bad Request');
                }
            }
        })();
        return;
    }

    if (urlPath === '/' || urlPath === '/a.html') {
        if (tokenKey !== SECRET_KEY) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('403 Forbidden: 您沒有權限存取此儀表板');
            return;
        }
    }

    if (urlPath === '/auth/google/callback') {
        handleGoogleOAuthCallback(parsedUrl, res);
        return;
    }

    const safeRoot = path.resolve(__dirname);
    let requestedFile = urlPath === '/' ? 'A.html' : req.url.split('?')[0].substring(1);

    if (requestedFile.toLowerCase() === 'admin.html') requestedFile = 'Admin.html';
    else if (requestedFile.toLowerCase() === 'b.html') requestedFile = 'B.html';
    else if (requestedFile.toLowerCase() === 'a.html') requestedFile = 'A.html';

    let filePath = path.resolve(safeRoot, requestedFile);

    if (!filePath.startsWith(safeRoot)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('403 Forbidden (Access Denied)');
        return;
    }

    let extname = path.extname(filePath);
    let contentType = 'text/html';
    if (extname === '.js') contentType = 'text/javascript';
    else if (extname === '.css') contentType = 'text/css';

    fs.readFile(filePath, (err, content) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('404 Not Found');
        } else {
            res.writeHead(200, { 'Content-Type': contentType + '; charset=utf-8' });
            res.end(content, 'utf-8');
        }
    });
});

// 核心狀態管理
const dashboardRooms = new Map();     // dashboardId -> Set(sockets)
const activeAdminSockets = new Set();
const activePhoneSockets = new Set();
const roomIcsUrls = new Map();
const roomConfigs = new Map();

function loadIcsConfig() {
    try {
        if (fs.existsSync(ICS_CONFIG_FILE)) {
            const rawData = fs.readFileSync(ICS_CONFIG_FILE, 'utf8');
            const jsonData = JSON.parse(rawData);
            for (let dashId in jsonData) {
                roomIcsUrls.set(dashId, jsonData[dashId]);
            }
        }
    } catch (e) {}
}
function saveIcsConfig() {
    try {
        const obj = {};
        for (let [dashId, urls] of roomIcsUrls.entries()) {
            obj[dashId] = urls;
        }
        fs.writeFileSync(ICS_CONFIG_FILE, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {}
}
loadIcsConfig();

function loadRoomConfig() {
    try {
        if (fs.existsSync(ROOM_CONFIG_FILE)) {
            const rawData = fs.readFileSync(ROOM_CONFIG_FILE, 'utf8');
            const jsonData = JSON.parse(rawData);
            for (let dashId in jsonData) {
                roomConfigs.set(dashId, jsonData[dashId]);
            }
            console.log(`[系統] 成功載入 ${roomConfigs.size} 個房間的持久化設定`);
        }
    } catch (e) {
        console.error("[系統] 載入 room_config.json 失敗：", e);
    }
}
function saveRoomConfig() {
    try {
        const obj = {};
        for (let [dashId, config] of roomConfigs.entries()) {
            obj[dashId] = config;
        }
        fs.writeFileSync(ROOM_CONFIG_FILE, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
        console.error("[系統] 儲存 room_config.json 失敗：", e);
    }
}
loadRoomConfig();

const SOCKET_IDLE_TIMEOUT_MS = 60 * 1000; // 配合 service.js 每 15 秒 ping，逾 60 秒無任何封包視為死連線

setInterval(() => {
    const now = Date.now();
    for (const [dashId, sockets] of dashboardRooms.entries()) {
        for (const s of sockets) {
            if (!s || s.destroyed) continue;
            const lastSeen = s.lastSeenAt || 0;
            if (lastSeen > 0 && (now - lastSeen) > SOCKET_IDLE_TIMEOUT_MS) {
                console.warn(`[WS 心跳逾時] [${dashId}] (${s.connId || 'unknown'}) 超過 ${SOCKET_IDLE_TIMEOUT_MS / 1000} 秒無回應，清理連線`);
                broadcastAdminLog(`[WS 心跳逾時] (${s.connId || 'unknown'}) 逾時清理`, dashId);
                s.destroy();
            }
        }
    }
}, 15000);

let lastRoomConfigMtime = 0;
setInterval(() => {
    try {
        if (fs.existsSync(ROOM_CONFIG_FILE)) {
            const stats = fs.statSync(ROOM_CONFIG_FILE);
            if (stats.mtimeMs > lastRoomConfigMtime) {
                lastRoomConfigMtime = stats.mtimeMs;
                loadRoomConfig();
                console.log("[系統] 偵測到 room_config.json 已更新，記憶體設定已自動熱重載 (Hot Reload)！");
            }
        }
    } catch (e) {}
}, 10000);

const icsCache = new Map();
const ICS_CACHE_TTL = 30 * 60 * 1000;

// ==========================================
// 統一的外送追蹤工作階段管理（支援同一房號多筆訂單並行追蹤）
// ==========================================
const activeTrackingSessions = new Map();

function stopUberTrackingSession(dashId, trackingUrl = null, reasonText = '已停止追蹤') {
    const key = (dashId || 'demo_tv').trim();
    const roomMap = activeTrackingSessions.get(key);
    if (!roomMap) return;

    if (trackingUrl) {
        const session = roomMap.get(trackingUrl);
        if (session && session.timer) {
            clearInterval(session.timer);
            session.timer = null;
        }
        roomMap.delete(trackingUrl);
        if (roomMap.size === 0) {
            activeTrackingSessions.delete(key);
        }
        console.log(`[Uber 追蹤] ${reasonText} (房號: ${key}, 網址: ${trackingUrl})`);
        broadcastAdminLog(`[Uber 追蹤] ${reasonText}`, key);
        return;
    }

    for (const [, session] of roomMap.entries()) {
        if (session && session.timer) {
            clearInterval(session.timer);
            session.timer = null;
        }
    }
    roomMap.clear();
    activeTrackingSessions.delete(key);
    console.log(`[Uber 追蹤] ${reasonText} (房號: ${key})`);
    broadcastAdminLog(`[Uber 追蹤] ${reasonText}`, key);
}

function startUberTrackingSession(trackingUrl, targetDash) {
    const dashId = (targetDash || 'demo_tv').trim();
    if (!trackingUrl) return;

    stopUberTrackingSession(dashId, trackingUrl, '重新啟動同單追蹤');

    if (!activeTrackingSessions.has(dashId)) {
        activeTrackingSessions.set(dashId, new Map());
    }
    const roomMap = activeTrackingSessions.get(dashId);

    const session = {
        timer: null,
        trackingUrl: trackingUrl,
        latestData: null
    };
    roomMap.set(trackingUrl, session);

    console.log(`[Uber 追蹤] 開始監控網址: ${trackingUrl} (房號: ${dashId}, 目前並行數: ${roomMap.size})`);
    broadcastAdminLog(`[Uber 追蹤] 開始監控訂單進度（並行第 ${roomMap.size} 單）`, dashId);

    const executeFetch = async () => {
        const currentRoomMap = activeTrackingSessions.get(dashId);
        if (!currentRoomMap || !currentRoomMap.has(session.trackingUrl)) {
            if (session.timer) {
                clearInterval(session.timer);
                session.timer = null;
            }
            return;
        }

        const result = await fetchUberTrackingData(session.trackingUrl);
        if (result.success) {
            const matchedOrder = findSimOrderByTrackingUrl(session.trackingUrl);
            const rawStatus = String((result.data && result.data.status) || '');
            const codeMatch = rawStatus.match(/\(([A-Z0-9_]+)\)/);
            const statusCode = (result.data && result.data.statusCode) || (codeMatch ? codeMatch[1] : rawStatus);

            const rawEta = String((result.data && result.data.eta) || '');
            const etaMatch = rawEta.match(/(\d+)/);
            const etaMinutes = (typeof (result.data && result.data.etaMinutes) === 'number')
                ? result.data.etaMinutes
                : (etaMatch ? parseInt(etaMatch[1], 10) : (statusCode === 'DELIVERED' ? 0 : null));

            const isSimTrackUrl = /\/track\/order_[a-zA-Z0-9_-]+/.test(String(session.trackingUrl || ''));
            if (isSimTrackUrl && !matchedOrder && statusCode === 'TRACKING') {
                stopUberTrackingSession(dashId, session.trackingUrl, '找不到對應模擬訂單（已清除或不存在），已停止殭屍輪詢');
                return;
            }

            const isDeliveredNow = (
                statusCode === 'DELIVERED' ||
                rawStatus.indexOf('DELIVERED') !== -1 ||
                etaMinutes === 0
            );

            const finalStatusCode = isDeliveredNow ? 'DELIVERED' : statusCode;
            const finalEtaMinutes = isDeliveredNow ? 0 : etaMinutes;

            if (isDeliveredNow && matchedOrder) {
                const deliveredIdx = ORDER_STAGES.findIndex((s) => s.status === 'DELIVERED');
                if (deliveredIdx !== -1 && matchedOrder.statusCode !== 'DELIVERED') {
                    applyStageToOrder(matchedOrder, deliveredIdx);
                    saveSimOrders();
                }
            }

            const finalEtaText = isDeliveredNow
                ? '已送達'
                : (result.data.eta || '');

            const finalStatusText = isDeliveredNow
                ? ((matchedOrder && matchedOrder.statusLabel ? matchedOrder.statusLabel : '餐點已送達') + ' (DELIVERED)')
                : (result.data.status || '');

            const normalizedPayload = Object.assign({}, result.data, {
                success: true,
                orderId: matchedOrder ? matchedOrder.id : (result.data.orderId || ''),
                merchantName: matchedOrder ? matchedOrder.merchantName : (result.data.merchantName || ''),
                status: finalStatusText,
                eta: finalEtaText,
                statusCode: finalStatusCode,
                etaMinutes: finalEtaMinutes,
                trackingUrl: session.trackingUrl
            });

            const prevStatusCode = session.latestData && session.latestData.statusCode;
            session.latestData = normalizedPayload;

            console.log(`[Uber 追蹤更新] [${normalizedPayload.orderId || session.trackingUrl}] ETA: ${normalizedPayload.eta} (${finalEtaMinutes}m), 狀態: ${finalStatusCode}`);
            broadcastAdminLog(`[Uber 追蹤更新] ${normalizedPayload.orderId || ''} ETA: ${normalizedPayload.eta}, 狀態: ${finalStatusCode}`, dashId);

            const shouldSendToTv = !(isDeliveredNow && prevStatusCode === 'DELIVERED');
            const tvSockets = dashboardRooms.get(dashId);
            if (shouldSendToTv && tvSockets) {
                for (let s of tvSockets) {
                    if (!s.destroyed) {
                        sendWs(s, {
                            type: 'uber_delivery_status_update',
                            data: normalizedPayload
                        });
                    }
                }
            }

            if (isDeliveredNow) {
                stopUberTrackingSession(dashId, session.trackingUrl, '訂單已送達，已停止該單輪詢');
            }
        } else {
            console.error(`[Uber 追蹤錯誤] ${result.error}`);
            broadcastAdminLog(`[Uber 追蹤錯誤] ${result.error}`, dashId);
        }
    };

    executeFetch();
    session.timer = setInterval(executeFetch, UBER_FETCH_S * 1000);
}

function sendWs(socket, dataObj) {
    if (!socket || socket.destroyed) return;
    const jsonStr = JSON.stringify(dataObj);
    const payloadBytes = Buffer.from(jsonStr, 'utf8');
    const length = payloadBytes.length;

    let frameHead;
    if (length < 126) {
        frameHead = Buffer.alloc(2);
        frameHead[1] = length;
    } else if (length < 65536) {
        frameHead = Buffer.alloc(4);
        frameHead[1] = 126;
        frameHead.writeUInt16BE(length, 2);
    } else {
        frameHead = Buffer.alloc(10);
        frameHead[1] = 127;
        frameHead.writeUInt32BE(0, 2);
        frameHead.writeUInt32BE(length, 6);
    }
    frameHead[0] = 0x81;
    socket.write(Buffer.concat([frameHead, payloadBytes]));
}

function broadcastAdminStatus() {
    const isAnyDashboardOnline = dashboardRooms.size > 0;
    const activeDashboards = Array.from(dashboardRooms.keys());

    const adminPayload = {
        type: "admin_status_sync",
        dashboardStatus: isAnyDashboardOnline ? "online" : "offline",
        activeDashboards: activeDashboards
    };

    for (let adminSocket of activeAdminSockets) {
        if (!adminSocket.destroyed) sendWs(adminSocket, adminPayload);
    }
}

function broadcastAdminLog(message, dashboardId = 'SYSTEM') {
    const logPayload = {
        type: 'admin_tv_log',
        dashboardId: dashboardId,
        message: message,
        time: new Date().toLocaleTimeString()
    };
    for (let adminSocket of activeAdminSockets) {
        if (!adminSocket.destroyed) sendWs(adminSocket, logPayload);
    }
}

function parseIcsContent(icsText, calendarType = 'ios') {
    const events = [];
    const rawLines = icsText.split(/\r\n|\n|\r/);
    const lines = [];
    for (let line of rawLines) {
        if ((line.startsWith(' ') || line.startsWith('\t')) && lines.length > 0) {
            lines[lines.length - 1] += line.substring(1);
        } else {
            lines.push(line);
        }
    }
    let currentEvent = null;
    const now = new Date();
    const windowStart = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const windowEnd = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

    for (let line of lines) {
        line = line.trim();
        if (line === 'BEGIN:VEVENT') {
            currentEvent = {};
        } else if (line === 'END:VEVENT' && currentEvent) {
            if (currentEvent.summary && currentEvent.dtstart) {
                const baseStart = parseIcsDateObj(currentEvent.dtstart);
                const baseEnd = parseIcsDateObj(currentEvent.dtend || currentEvent.dtstart);
                const duration = baseEnd.getTime() - baseStart.getTime();
                const rrule = currentEvent.rrule || '';
                if (!rrule) {
                    if (baseEnd >= windowStart && baseStart <= windowEnd) {
                        addEventInstance(events, currentEvent, baseStart, baseEnd, calendarType);
                    }
                } else {
                    expandRecurringEvents(events, currentEvent, baseStart, duration, rrule, windowStart, windowEnd, calendarType);
                }
            }
            currentEvent = null;
        } else if (currentEvent) {
            if (line.startsWith('SUMMARY:')) currentEvent.summary = line.substring(8);
            else if (line.startsWith('UID:')) currentEvent.uid = line.substring(4);
            else if (line.startsWith('DTSTART')) {
                currentEvent.dtstart = line;
                if (line.includes('VALUE=DATE')) {
                    currentEvent.isAllDay = true;
                }
            }
            else if (line.startsWith('DTEND')) currentEvent.dtend = line;
            else if (line.startsWith('RRULE:')) currentEvent.rrule = line.substring(6);
        }
    }
    console.log(`[ICS 解析完畢] 類別: ${calendarType}, 總共解析出有效行程筆數: ${events.length}`);
    broadcastAdminLog(`[ICS 解析完畢] 類別: ${calendarType}, 總共解析出有效行程筆數: ${events.length}`, 'SYSTEM');
    return events;
}

function parseIcsDateObj(lineStr) {
    if (!lineStr) return new Date();
    let tzid = null;
    const tzidMatch = lineStr.match(/TZID=([^:\s]+)/);
    if (tzidMatch) {
        tzid = tzidMatch[1].trim();
    }
    const isUtc = lineStr.endsWith('Z');
    const parts = lineStr.split(':');
    const val = parts[parts.length - 1].replace('Z', '');
    if (val.length < 8) return new Date();

    const y = parseInt(val.substring(0, 4), 10);
    const m = parseInt(val.substring(4, 6), 10) - 1;
    const d = parseInt(val.substring(6, 8), 10);

    if (val.length >= 15) {
        let h = parseInt(val.substring(9, 11), 10);
        let min = parseInt(val.substring(11, 13), 10);
        let s = parseInt(val.substring(13, 15), 10);

        if (isUtc || !tzid) {
            return new Date(Date.UTC(y, m, d, h, min, s));
        } else {
            const tentativeUtc = new Date(Date.UTC(y, m, d, h, min, s));
            try {
                const utcDate = new Date(tentativeUtc.toLocaleString('en-US', { timeZone: 'UTC' }));
                const tzDate = new Date(tentativeUtc.toLocaleString('en-US', { timeZone: tzid }));
                const offsetMs = tzDate.getTime() - utcDate.getTime();
                return new Date(tentativeUtc.getTime() - offsetMs);
            } catch (e) {
                return tentativeUtc;
            }
        }
    } else {
        return new Date(Date.UTC(y, m, d, 0, 0, 0));
    }
}

function addEventInstance(events, currentEvent, startObj, endObj, calendarType) {
    const dateStr = startObj.toISOString().split('T')[0];
    const baseKey = currentEvent.uid || currentEvent.summary || 'event';
    const uniqueKey = `${calendarType}_${baseKey}_${dateStr}`;
    const isIos = (calendarType === 'ios');
    events.push({
        id: 'ical-' + crypto.createHash('md5').update(uniqueKey).digest('hex').substring(0, 10),
        deviceId: isIos ? 'IOS_ICAL' : 'ICS_CALENDAR',
        senderName: isIos ? 'iCloud 行事曆' : 'iCal 行事曆',
        source: isIos ? 'icloud' : 'ics',
        title: currentEvent.summary,
        start: startObj.toISOString(),
        end: endObj.toISOString(),
        isAllDay: !!currentEvent.isAllDay,
        timestamp: new Date().toISOString()
    });
}

function expandRecurringEvents(events, currentEvent, baseStart, duration, rruleStr, windowStart, windowEnd, calendarType) {
    const freqMatch = rruleStr.match(/FREQ=([A-Z]+)/);
    if (!freqMatch) return;
    const freq = freqMatch[1];
    const dayMap = { 'SU': 0, 'MO': 1, 'TU': 2, 'WE': 3, 'TH': 4, 'FR': 5, 'SA': 6 };
    let byDays = [];
    const byDayMatch = rruleStr.match(/BYDAY=([A-Z,]+)/);
    if (byDayMatch) byDays = byDayMatch[1].split(',').map(d => dayMap[d]).filter(d => d !== undefined);

    let loopDate = new Date(windowStart.getTime());
    if (loopDate < baseStart) loopDate = new Date(baseStart.getTime());
    loopDate.setUTCHours(0, 0, 0, 0);
    const endLimit = new Date(windowEnd.getTime());

    while (loopDate <= endLimit) {
        let match = false;
        const dayOfWeek = loopDate.getUTCDay();
        const dateNum = loopDate.getUTCDate();
        const monthNum = loopDate.getUTCMonth();
        const yearNum = loopDate.getUTCFullYear();
        const baseDayOfWeek = baseStart.getUTCDay();

        if (freq === 'DAILY') {
            if (loopDate >= baseStart) match = true;
        } else if (freq === 'YEARLY') {
            if (dateNum === baseStart.getUTCDate() && monthNum === baseStart.getUTCMonth() && loopDate >= baseStart) match = true;
        } else if (freq === 'MONTHLY') {
            if (dateNum === baseStart.getUTCDate() && loopDate >= baseStart) match = true;
        } else if (freq === 'WEEKLY') {
            if (byDays.length > 0) {
                if (byDays.includes(dayOfWeek) && loopDate >= baseStart) match = true;
            } else {
                if (dayOfWeek === baseDayOfWeek && loopDate >= baseStart) match = true;
            }
        }

        if (match) {
            const instanceStart = new Date(Date.UTC(yearNum, monthNum, dateNum, baseStart.getUTCHours(), baseStart.getUTCMinutes(), baseStart.getUTCSeconds()));
            const instanceEnd = new Date(instanceStart.getTime() + duration);
            if (instanceEnd >= windowStart && instanceStart <= windowEnd) {
                addEventInstance(events, currentEvent, instanceStart, instanceEnd, calendarType);
            }
        }
        loopDate.setUTCDate(loopDate.getUTCDate() + 1);
    }
}

function normalizeIcsUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    let clean = rawUrl.trim();
    if (!clean) return '';
    if (/^webcal:\/\//i.test(clean)) {
        clean = clean.replace(/^webcal:\/\//i, 'https://');
    } else if (!/^https?:\/\//i.test(clean)) {
        clean = 'https://' + clean;
    }
    return clean;
}

function fetchAndParseIcs(rawUrl, calendarType, callback) {
    const url = normalizeIcsUrl(rawUrl);
    if (!url) { callback([]); return; }
    const cacheKey = `${calendarType}_${url}`;
    const now = Date.now();
    if (icsCache.has(cacheKey)) {
        const cached = icsCache.get(cacheKey);
        if (now < cached.expireAt) {
            console.log(`[ICS Cache 命中] 類別: ${calendarType}, 筆數: ${cached.events.length}`);
            broadcastAdminLog(`[ICS Cache 命中] 類別: ${calendarType}, 筆數: ${cached.events.length}`, 'SYSTEM');
            callback(cached.events);
            return;
        }
    }
    const client = url.startsWith('https') ? https : http;
    client.get(url, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
            console.log(`[ICS 下載成功] 類別: ${calendarType}, 內容大小: ${data.length} bytes`);
            broadcastAdminLog(`[ICS 下載成功] 類別: ${calendarType}, 內容大小: ${data.length} bytes`, 'SYSTEM');
            try {
                const events = parseIcsContent(data, calendarType);
                icsCache.set(cacheKey, { events, expireAt: Date.now() + ICS_CACHE_TTL });
                callback(events);
            } catch (e) {
                console.error(`[ICS 解析例外錯誤] 類別: ${calendarType}`, e);
                callback([]);
            }
        });
    }).on('error', (err) => {
        console.error(`[ICS 下載失敗] 類別: ${calendarType}`, err);
        callback([]);
    });
}

function pushBindResultToDashboard(dashboardId, payload) {
    const sockets = dashboardRooms.get(dashboardId);
    if (!sockets || sockets.size === 0) {
        return false;
    }
    let sentCount = 0;
    for (const tvSocket of sockets) {
        if (!tvSocket.destroyed) {
            sendWs(tvSocket, payload);
            sentCount++;
        }
    }
    return sentCount > 0;
}

async function handleGoogleOAuthCallback(parsedUrl, res) {
    const code = parsedUrl.searchParams.get("code");
    const state = parsedUrl.searchParams.get("state");
    const oauthError = parsedUrl.searchParams.get("error");

    if (!state || !pendingGoogleAuthStates.has(state)) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Google 綁定失敗：無效或已過期的 state 參數，請回電視端重新發起綁定。</h3>");
        return;
    }

    const sessionInfo = pendingGoogleAuthStates.get(state);
    pendingGoogleAuthStates.delete(state);
    const targetDashboardId = sessionInfo.dashboardId;

    if (Date.now() > sessionInfo.expiresAt) {
        pushBindResultToDashboard(targetDashboardId, {
            type: "google_oauth_bind_result",
            success: false,
            state: state,
            message: "授權工作階段已逾時，請重新發起綁定"
        });
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Google 綁定逾時，請回電視端重新操作。</h3>");
        return;
    }

    if (oauthError || !code) {
        const errMsg = oauthError ? ("使用者取消或拒絕授權: " + oauthError) : "未收到授權碼 code";
        pushBindResultToDashboard(targetDashboardId, {
            type: "google_oauth_bind_result",
            success: false,
            state: state,
            message: errMsg
        });
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>Google 授權未完成：" + errMsg + "</h3>");
        return;
    }

    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
        pushBindResultToDashboard(targetDashboardId, {
            type: "google_oauth_bind_result",
            success: false,
            state: state,
            message: "伺服器尚未設定 GOOGLE_CLIENT_ID 或 GOOGLE_CLIENT_SECRET"
        });
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>伺服器端尚未設定 Google OAuth 憑證。</h3>");
        return;
    }

    try {
        const tokenResp = await postFormUrlEncoded("oauth2.googleapis.com", "/token", {
            code: code,
            client_id: GOOGLE_CLIENT_ID,
            client_secret: GOOGLE_CLIENT_SECRET,
            redirect_uri: GOOGLE_REDIRECT_URI,
            grant_type: "authorization_code"
        });

        if (tokenResp.statusCode !== 200 || !tokenResp.body || !tokenResp.body.refresh_token) {
            const detailErr = (tokenResp.body && tokenResp.body.error_description) ||
                              (tokenResp.body && tokenResp.body.error) ||
                              "未取得 refresh_token（請確認已帶 prompt=consent 或曾撤銷舊授權）";
            console.error("[Google OAuth] 換取 refresh_token 失敗:", tokenResp.statusCode, tokenResp.body);
            pushBindResultToDashboard(targetDashboardId, {
                type: "google_oauth_bind_result",
                success: false,
                state: state,
                message: detailErr
            });
            res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<h3>換取 refresh_token 失敗：" + detailErr + "</h3>");
            return;
        }

        const tokenData = tokenResp.body;
        const userInfo = await fetchGoogleUserInfo(tokenData.access_token);
        const userEmail = userInfo.email || "";
        const userName = userInfo.name || "";
        const accountLabel = (userName && userEmail) ? `${userName} (${userEmail})` : (userEmail || userName || "Google 帳號");
        const pushed = pushBindResultToDashboard(targetDashboardId, {
            type: "google_oauth_bind_result",
            success: true,
            state: state,
            refreshToken: tokenData.refresh_token,
            accessToken: tokenData.access_token || "",
            expiresIn: tokenData.expires_in || 3600,
            calendarId: "primary",
            email: userEmail,
            name: userName,
            label: accountLabel
        });

        console.log(`[Google OAuth] 房號 [${targetDashboardId}] 取得 refresh_token 成功，推送電視狀態: ${pushed}`);
        broadcastAdminLog(`[Google OAuth] 房號 [${targetDashboardId}] 綁定成功並已推送憑證`, targetDashboardId);

        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
            "<h3>Google 帳號授權成功！</h3>" +
            "<p>憑證已傳送至電視端（房號：" + targetDashboardId + "），您可以關閉此視窗並回到電視查看。</p>"
        );
    } catch (err) {
        console.error("[Google OAuth] 交換 Token 發生例外:", err);
        pushBindResultToDashboard(targetDashboardId, {
            type: "google_oauth_bind_result",
            success: false,
            state: state,
            message: "向 Google 換取 Token 時發生網路或系統錯誤"
        });
        res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h3>交換 Token 發生錯誤，請稍後再試。</h3>");
    }
}

server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    const acceptKey = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');

    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptKey + '\r\n\r\n');
    socket.connId = 'ws_' + crypto.randomBytes(4).toString('hex');
    socket.lastSeenAt = Date.now();

    let currentClientType = null;
    let currentDashboardId = null;
    let boundDashboardId = null;
    let boundDeviceId = null;

    socket.on('data', (buffer) => {
        try {
            socket.lastSeenAt = Date.now();
            let opcode = buffer[0] & 0x0f;
            if (opcode === 0x8) { socket.end(); return; }
            if (opcode !== 0x1) return;

            let mask = (buffer[1] & 0x80) !== 0;
            let payloadLen = buffer[1] & 0x7f;
            let offset = 2;

            if (payloadLen === 126) { payloadLen = buffer.readUInt16BE(2); offset = 4; }
            else if (payloadLen === 127) { payloadLen = Number(buffer.readBigUInt64BE(2)); offset = 10; }

            let masks = mask ? buffer.slice(offset, offset + 4) : null;
            offset += mask ? 4 : 0;
            let payload = buffer.slice(offset, offset + payloadLen);

            if (mask) { for (let i = 0; i < payload.length; i++) payload[i] ^= masks[i % 4]; }

            const data = JSON.parse(payload.toString('utf8'));
            // 1. 管理端註冊
            if (data.type === 'register_admin') {
                if (data.key !== ADMIN_SECRET_KEY) {
                    sendWs(socket, { type: 'auth_error', message: '認證失敗：管理員金鑰錯誤' });
                    socket.end();
                    return;
                }
                activeAdminSockets.add(socket);
                currentClientType = 'admin';
                broadcastAdminStatus();
                return;
            }

            // 2. 電視端註冊
            if (data.type === 'register_dashboard') {
                currentDashboardId = data.dashboardId || 'demo_tv';
                currentClientType = 'dashboard';
                socket.dashboardId = currentDashboardId;
                socket.lastSeenAt = Date.now();
    
                if (!dashboardRooms.has(currentDashboardId)) {
                    dashboardRooms.set(currentDashboardId, new Set());
                }
                const roomSockets = dashboardRooms.get(currentDashboardId);
                for (const s of roomSockets) {
                    if (!s || s.destroyed || s.closed || (s !== socket && !s.writable)) {
                        roomSockets.delete(s);
                    }
                }
                roomSockets.add(socket);
                console.log(`📺[TV] [${currentDashboardId}] 註冊成功上線`);
                broadcastAdminLog(`📺[TV] [${currentDashboardId}] 註冊成功上線`);
                sendWs(socket, { type: 'registered_dashboard_success', dashboardId: currentDashboardId });
                broadcastAdminStatus();

                let allEvents = [];
                let pending = 0;
                const sendMergedCalendars = () => {
                    pending--;
                    if (pending <= 0) sendWs(socket, { type: 'ics_sync_result', calendars: allEvents });
                };

                const urls = roomIcsUrls.get(currentDashboardId);
                if (urls) {
                    if (urls.iosUrl) {
                        pending++;
                        fetchAndParseIcs(urls.iosUrl, 'ios', (events) => { allEvents = allEvents.concat(events); sendMergedCalendars(); });
                    }
                }
                return;
            }

            // 3. 手機端註冊
            if (data.type === 'register_phone') {
                const requestedTv = (data.targetDashboard || "").trim();
                if (!requestedTv || !dashboardRooms.has(requestedTv)) {
                    sendWs(socket, { type: 'register_error', message: `註冊失敗：找不到指定的電視 ID [${requestedTv}]` });
                    return;
                }
                // 若原本已綁定其他 TV 且有 deviceId，先通知舊 TV 該手機已切換/離線
                if (boundDashboardId && boundDashboardId !== requestedTv && boundDeviceId) {
                    const oldTvSockets = dashboardRooms.get(boundDashboardId);
                    if (oldTvSockets) {
                        for (let oldTvS of oldTvSockets) {
                            if (!oldTvS.destroyed) {
                                sendWs(oldTvS, { type: "phone_disconnected", deviceId: boundDeviceId });
                            }
                        }
                    }
                }
                currentClientType = 'phone';
                boundDashboardId = requestedTv;
                boundDeviceId = data.preferredId || null;
                socket.boundDashboardId = requestedTv;
                socket.boundDeviceId = data.preferredId || null;
                activePhoneSockets.add(socket);

                const tvSockets = dashboardRooms.get(requestedTv);
                if (tvSockets) {
                    for (let tvSocket of tvSockets) {
                        if (!tvSocket.destroyed) {
                            sendWs(tvSocket, {
                                type: 'tv_handle_phone_register',
                                sourceSocketId: socket._socketId || (socket._socketId = crypto.randomBytes(8).toString('hex')),
                                token: data.token,
                                preferredId: data.preferredId,
                                name: data.name,
                                roomNickName: data.roomNickName || ''
                            });
                            socket._targetTvSocket = tvSocket;
                        }
                    }
                }
                return;
            }

            // 4. 電視端回傳手機註冊結果
            if (data.type === 'tv_phone_register_result') {
                for (let phoneSock of activePhoneSockets) {
                    if (phoneSock._socketId === data.targetSocketId) {
                        if (data.success) {
                            boundDeviceId = data.deviceId;
                            phoneSock.boundDeviceId = data.deviceId;
                            phoneSock.boundDashboardId = data.roomId;

                            sendWs(phoneSock, {
                                type: 'registered_success',
                                deviceId: data.deviceId,
                                name: data.name,
                                token: data.token,
                                roomId: data.roomId,
                                roomNickName: data.roomNickName || '',
                                iosIcsUrl: data.iosIcsUrl,
                                googleBound: !!data.googleBound,
                                googleAccountLabel: data.googleAccountLabel || '',
                                googleCalendars: data.googleCalendars || [],
                                googleTaskLists: data.googleTaskLists || []
                            });
                        } else {
                            sendWs(phoneSock, { type: 'register_error', message: data.message || '註冊失敗' });
                        }
                        break;
                    }
                }
                return;
            }

            // 5. 管理端查詢房間狀態
            if (data.type === 'admin_query_room_status') {
                const targetDash = data.targetDashboard || 'demo_tv';
                const tvSockets = dashboardRooms.get(targetDash);
                if (tvSockets) {
                    for (let tvSocket of tvSockets) {
                        if (!tvSocket.destroyed) {
                            sendWs(tvSocket, { type: 'admin_query_room_status' });
                        }
                    }
                }
                return;
            }

            // 6. 電視端廣播房間狀態給 Admin
            if (data.type === 'room_status_response') {
                broadcastAdminLog(`📥 收到 TV(${data.roomId}) 房號狀態更新，轉發給 Admin`);
                for (let adminSocket of activeAdminSockets) {
                    if (!adminSocket.destroyed) sendWs(adminSocket, data);
                }
                if (data.roomId) {
                    for (let phoneSock of activePhoneSockets) {
                        if (!phoneSock.destroyed && phoneSock.boundDashboardId === data.roomId) {
                            sendWs(phoneSock, data);
                        }
                    }
                }
                return;
            }

            // 7. 管理端發起強制解除裝置
            if (data.type === 'admin_force_unregister') {
                if (data.key !== ADMIN_SECRET_KEY) return;
                const targetId = data.targetDeviceId;
                const targetDash = data.targetDashboard;

                const tvSockets = dashboardRooms.get(targetDash);
                if (tvSockets) {
                    for (let tvS of tvSockets) {
                        if (!tvS.destroyed) sendWs(tvS, { type: 'admin_force_unregister', targetDeviceId: targetId });
                    }
                }

                for (let phoneSock of activePhoneSockets) {
                    if (!phoneSock.destroyed && phoneSock.boundDashboardId === targetDash && phoneSock.boundDeviceId === targetId) {
                        console.log(`[SYSTEM] 執行強制解除：已發送 unregistered 給手機端 [${targetId}]`);
                        broadcastAdminLog(`[SYSTEM] 執行強制解除：已發送 unregistered 給手機端 [${targetId}]`, targetDash);
                        sendWs(phoneSock, { type: 'unregistered' });
                    }
                }
                return;
            }

            // 8. 泛用訊息與指令轉發
            if (data.type === 'message' ||
                data.type === 'calendar' ||
                data.type === 'todo' ||
                data.type === 'delivery_order' ||
                data.type === 'config_update_server_ip' ||
                data.type.includes('traffic') ||
                data.type.includes('phone_name_sync')) {

                let targetDash = null;
                if (currentClientType === 'admin') {
                    targetDash = (data.targetDashboard || "").trim();
                } else if (currentClientType === 'phone') {
                    targetDash = boundDashboardId;
                } else if (currentClientType === 'dashboard') {
                    targetDash = (data.dashboard || data.targetDashboard || currentDashboardId || "").trim();
                }

                if (!targetDash || !dashboardRooms.has(targetDash)) {
                    sendWs(socket, { type: 'error', message: `發送失敗：${targetDash}目標電視未上線` });
                    broadcastAdminLog(`[SYSTEM] 發送失敗：${targetDash}目標電視未上線`, targetDash);
                    return;
                }

                data.targetDashboard = targetDash;
                const sockets = dashboardRooms.get(targetDash);
                if (sockets) {
                    for (let s of sockets) {
                        if (!s.destroyed) sendWs(s, data);
                    }
                }

                if (currentClientType === 'phone' && boundDashboardId && boundDeviceId) {
                    activePhoneSockets.add(socket);
                }
                return;
            }

            // 9. 管理端強制重啟電視
            if (data.type === 'admin_force_restart_dashboard') {
                if (data.key !== ADMIN_SECRET_KEY) return;
                for (let [dashId, sockets] of dashboardRooms.entries()) {
                    for (let s of sockets) {
                        if (!s.destroyed) {
                            sendWs(s, { type: 'force_disconnect', message: '管理員已強制重啟電視端。' });
                            s.end();
                        }
                    }
                }
                dashboardRooms.clear();
                broadcastAdminLog(`[Admin] 所有 TV Dashboard 已被強制重啟`);
                broadcastAdminStatus();
                return;
            }

            // 10. 更新 iCal 訂閱網址
            if (data.type === 'update_ics_url') {
                const targetDash = (currentClientType === 'phone') ? boundDashboardId : (data.targetDashboard || currentDashboardId);
                if (targetDash) {
                    if (!roomIcsUrls.has(targetDash)) {
                        roomIcsUrls.set(targetDash, { iosUrl: '' });
                    }
                    const urls = roomIcsUrls.get(targetDash);
                    icsCache.delete(`ios_${urls.iosUrl}`);

                    let updatedCalendarType = data.calendarType || 'ios';
                    let updatedIcsUrl = data.icsUrl || '';

                    if (updatedCalendarType === 'ios') {
                        urls.iosUrl = updatedIcsUrl;
                    }
                    roomIcsUrls.set(targetDash, urls);
                    saveIcsConfig();

                    const tvSockets = dashboardRooms.get(targetDash);
                    if (tvSockets) {
                        for (let s of tvSockets) {
                            if (!s.destroyed) {
                                sendWs(s, {
                                    type: 'update_ics_url',
                                    calendarType: updatedCalendarType,
                                    icsUrl: updatedIcsUrl
                                });
                                sendWs(s, { type: 'admin_query_room_status' });
                            }
                        }
                    }

                    let allEvents = [];
                    let pending = 0;

                    const checkAndSend = () => {
                        pending--;
                        if (pending <= 0) {
                            if (tvSockets) {
                                for (let s of tvSockets) {
                                    if (!s.destroyed) {
                                        sendWs(s, { type: 'ics_sync_result', calendars: allEvents });
                                    }
                                }
                            }
                        }
                    };

                    if (urls.iosUrl) pending++;

                    if (pending === 0) {
                        if (tvSockets) {
                            for (let s of tvSockets) {
                                if (!s.destroyed) {
                                    sendWs(s, { type: 'ics_sync_result', calendars: [] });
                                }
                            }
                        }
                    } else {
                        if (urls.iosUrl) {
                            fetchAndParseIcs(urls.iosUrl, 'ios', (events) => {
                                allEvents = allEvents.concat(events);
                                checkAndSend();
                            });
                        }
                    }
                }
                return;
            }

            // 11. 手動觸發 ICS 同步
            if (data.type === 'request_ics_sync') {
                const targetDash = data.dashboard || data.targetDashboard || currentDashboardId || 'demo_tv';
                if (data.iosIcsUrl && String(data.iosIcsUrl).trim()) {
                    const currentCfg = roomIcsUrls.get(targetDash) || {};
                    currentCfg.iosUrl = String(data.iosIcsUrl).trim();
                    roomIcsUrls.set(targetDash, currentCfg);
                    icsCache.delete(`ios_${currentCfg.iosUrl}`);
                    saveIcsConfig();
                }

                const urls = roomIcsUrls.get(targetDash);
                if (!urls || !urls.iosUrl) {
                    sendWs(socket, { type: 'ics_sync_result', calendars: [] });
                    return;
                }

                let allEvents = [];
                let pending = 0;

                const checkAndSend = () => {
                    pending--;
                    if (pending <= 0) {
                        sendWs(socket, { type: 'ics_sync_result', calendars: allEvents });
                    }
                };

                if (urls.iosUrl) pending++;

                if (urls.iosUrl) {
                    fetchAndParseIcs(urls.iosUrl, 'ios', (events) => {
                        allEvents = allEvents.concat(events);
                        checkAndSend();
                    });
                }
                return;
            }

            // 12. 清除 ICS 快取
            if (data.type === 'admin_clear_ics_cache') {
                if (data.key !== ADMIN_SECRET_KEY) {
                    sendWs(socket, { type: 'auth_error', message: '認證失敗：管理員金鑰錯誤' });
                    return;
                }
                icsCache.clear();
                for (let [dashId, sockets] of dashboardRooms.entries()) {
                    const urls = roomIcsUrls.get(dashId);
                    if (urls && urls.iosUrl) {
                        fetchAndParseIcs(urls.iosUrl, 'ios', (events) => {
                            for (let s of sockets) {
                                if (!s.destroyed) {
                                    sendWs(s, { type: 'ics_sync_result', calendars: events });
                                }
                            }
                        });
                    }
                }
                sendWs(socket, { type: 'admin_action_success', message: 'ICS 快取已清除, 且已自動推播最新行程至在線電視' });
                return;
            }

            // 13. 啟動外送追蹤（走統一工作階段函式）
            if (data.type === 'start_uber_tracking') {
                const trackingUrl = data.trackingUrl;
                const targetDash = (data.targetDashboard || currentDashboardId || 'demo_tv').trim();

                if (!trackingUrl) {
                    sendWs(socket, { type: 'error', message: '追蹤失敗：未提供 Tracking URL' });
                    return;
                }

                startUberTrackingSession(trackingUrl, targetDash);
                return;
            }

            // 14. 停止外送追蹤
            if (data.type === 'stop_uber_tracking') {
                const targetDash = (data.targetDashboard || currentDashboardId || 'demo_tv').trim();
                const specificUrl = data.trackingUrl ? String(data.trackingUrl).trim() : null;
                stopUberTrackingSession(targetDash, specificUrl, '已停止追蹤');
                return;
            }

            // 15. 同步房間設定檔
            if (data.type === 'sync_room_config') {
                const targetDash = data.dashboardId || currentDashboardId;
                if (targetDash) {
                    if (typeof data.iosUrl === 'string') {
                        roomIcsUrls.set(targetDash, { iosUrl: data.iosUrl.trim() });
                        saveIcsConfig();
                    }
                    if (data.roomConfig) {
                        roomConfigs.set(targetDash, data.roomConfig);
                        saveRoomConfig();
                    }
                    sendWs(socket, {
                        type: 'sync_room_config_result',
                        success: true,
                        message: '伺服器設定已與電視端對齊成功'
                    });
                    broadcastAdminLog(`[SYSTEM] 房號 [${targetDash}] 設定檔已成功與伺服器對齊`, targetDash);
                }
                return;
            }

            // 16. 手動觸發 Google Tasks 同步（WebSocket）
            if (data.type === 'request_google_tasks_sync') {
                (async () => {
                    const targetDash = (data.dashboardId || data.targetDashboard || currentDashboardId || 'demo_tv').trim();
                    const tasklistId = (data.tasklistId || '@default').trim();
                    const showCompleted = data.showCompleted === true;
                    const accessToken = data.accessToken ? String(data.accessToken).trim() : '';
                    const refreshToken = data.refreshToken ? String(data.refreshToken).trim() : '';

                    const qs = new URLSearchParams({
                        showCompleted: showCompleted ? 'true' : 'false',
                        showHidden: 'false',
                        maxResults: String(data.maxResults || 50)
                    });
                    const apiPath = `/tasks/v1/lists/${encodeURIComponent(tasklistId)}/tasks?${qs.toString()}`;
                    const result = await callGoogleTasksWithAutoRefresh('GET', apiPath, accessToken, refreshToken);

                    if (!result.ok) {
                        sendWs(socket, {
                            type: 'google_tasks_sync_result',
                            success: false,
                            dashboardId: targetDash,
                            tasklistId: tasklistId,
                            message: result.error,
                            tasks: []
                        });
                        return;
                    }

                    const tasks = (result.data && Array.isArray(result.data.items)) ? result.data.items : [];
                    sendWs(socket, {
                        type: 'google_tasks_sync_result',
                        success: true,
                        dashboardId: targetDash,
                        tasklistId: tasklistId,
                        tasks: tasks,
                        accessToken: result.accessToken
                    });
                })();
                return;
            }

            // 17. Google OAuth 授權網址（已包含 Google Tasks scope）
            if (data.type === 'request_google_auth_url') {
                const targetDash = (data.dashboardId || currentDashboardId || 'demo_tv').trim();
                if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
                    sendWs(socket, {
                        type: 'google_auth_url_error',
                        message: '伺服器尚未設定 GOOGLE_CLIENT_ID 或 GOOGLE_CLIENT_SECRET'
                    });
                    return;
                }

                const state = crypto.randomBytes(16).toString('hex');
                const now = Date.now();
                pendingGoogleAuthStates.set(state, {
                    dashboardId: targetDash,
                    createdAt: now,
                    expiresAt: now + GOOGLE_AUTH_TTL_MS
                });

                const authParams = new URLSearchParams({
                    client_id: GOOGLE_CLIENT_ID,
                    redirect_uri: GOOGLE_REDIRECT_URI,
                    response_type: "code",
                    scope: "https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/tasks https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile",
                    access_type: "offline",
                    prompt: "consent",
                    state: state
                });

                const authUrl = "https://accounts.google.com/o/oauth2/v2/auth?" + authParams.toString();
                sendWs(socket, {
                    type: 'google_auth_url_result',
                    authUrl: authUrl,
                    state: state,
                    expiresIn: Math.floor(GOOGLE_AUTH_TTL_MS / 1000)
                });
                return;
            }

            // 18. Ping 測試
            if (data.type === 'ping') {
                socket.lastSeenAt = Date.now();
                sendWs(socket, { type: 'pong' });
                return;
            }
        } catch (e) {}
    });

    socket.on('close', () => {
        activePhoneSockets.delete(socket);
        if (activeAdminSockets.has(socket)) activeAdminSockets.delete(socket);

        if (currentDashboardId && dashboardRooms.has(currentDashboardId)) {
            dashboardRooms.get(currentDashboardId).delete(socket);
            if (dashboardRooms.get(currentDashboardId).size === 0) dashboardRooms.delete(currentDashboardId);
            broadcastAdminStatus();
        }

        if (currentClientType === 'phone' && boundDashboardId && boundDeviceId) {
            const tvSockets = dashboardRooms.get(boundDashboardId);
            if (tvSockets) {
                for (let tvS of tvSockets) {
                    if (!tvS.destroyed) {
                        sendWs(tvS, { type: "phone_disconnected", deviceId: boundDeviceId });
                    }
                }
            }
        }
    });

    socket.on('error', () => {});
});

server.listen(3000, () => {
    console.log('【SYSTEM】 伺服器已啟動 - 埠口: 3000');
});