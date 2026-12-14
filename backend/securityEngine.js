/**
 * CSTV Master Security Engine
 * Professional Anti-Theft Domain & IP Whitelisting, Access Control, and Real-Time Audit Monitoring
 * Dedicated & Isolated Module
 */

const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const { redisClient, getFailoverStatus } = require('./streamCore');

// Admin Credentials
const ADMIN_ID = 'Igwasim';
const ADMIN_PASS = 'Asdf123#';
const JWT_SECRET = 'cstv_master_secret_key_889922_guard';

const DB_FILE = path.join(__dirname, 'whitelist_database.json');

// Default Pre-Seeded Whitelist Entries (Fallbacks)
const DEFAULT_DOMAINS = [
  { domain: 'punt666.biz', entryType: 'domain', casino: true, sports: true, status: 'active', note: 'Authorized Entity' },
  { domain: 'dream444.fun', entryType: 'domain', casino: true, sports: false, status: 'active', note: 'Authorized Entity' },
  { domain: 'exchange444.com', entryType: 'domain', casino: true, sports: true, status: 'active', note: 'Authorized Entity' },
  { domain: 'universeapi.site', entryType: 'domain', casino: true, sports: true, status: 'active', note: 'Authorized Entity' },
  { domain: 'chimneysolutions.info', entryType: 'domain', casino: true, sports: true, status: 'active', note: 'Primary Domain' },
  { domain: 'cstv.chimneysolutions.info', entryType: 'domain', casino: true, sports: true, status: 'active', note: 'Streaming Subdomain' },
  { domain: '139.59.162.241', entryType: 'ip', casino: true, sports: true, status: 'active', note: 'VPS Host IP (DigitalOcean)' },
  { domain: '72.61.172.110', entryType: 'ip', casino: true, sports: true, status: 'active', note: 'VPS Host IP' },
  { domain: 'localhost', entryType: 'domain', casino: true, sports: true, status: 'active', note: 'Local Testing' },
  { domain: '127.0.0.1', entryType: 'ip', casino: true, sports: true, status: 'active', note: 'Loopback IP' },
  { domain: 'aura.igambli.com', entryType: 'domain', casino: true, sports: true, status: 'active', note: 'Client: Aura Igambli' }
];

const whitelistMap = new Map();
const partnersMap = new Map();
const auditLogs = [];
let enforceWhitelist = true;
let allowDirectAccess = false; // Strict Anti-Theft: Direct address bar / New tab / Postman blocked by default

// Custom Countermeasure Messages (Domain -> { domain, heading, message, active, updatedAt })
const customMessagesMap = new Map();
let globalCustomMessage = {
  heading: 'Protected CSTV Broadcast Notice',
  message: 'This live broadcast is protected by CSTV Master Guard. Unauthorized broadcasting on this domain is strictly prohibited.',
  active: false,
  updatedAt: new Date().toISOString()
};

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function getCustomMessageForTarget(domain, clientIp) {
  let cleanDomain = domain ? String(domain).toLowerCase().trim() : '';
  if (cleanDomain.startsWith('direct: ')) cleanDomain = cleanDomain.replace('direct: ', '').trim();
  let cleanIp = clientIp ? String(clientIp).toLowerCase().trim() : '';

  // 1. Direct match on domain or IP in customMessagesMap
  if (cleanDomain && customMessagesMap.has(cleanDomain)) {
    const m = customMessagesMap.get(cleanDomain);
    if (m && m.active) return m;
  }
  if (cleanIp && customMessagesMap.has(cleanIp)) {
    const m = customMessagesMap.get(cleanIp);
    if (m && m.active) return m;
  }
  if (cleanIp && customMessagesMap.has(`direct: ${cleanIp}`)) {
    const m = customMessagesMap.get(`direct: ${cleanIp}`);
    if (m && m.active) return m;
  }
  if (cleanIp && customMessagesMap.has(`direct_${cleanIp}`)) {
    const m = customMessagesMap.get(`direct_${cleanIp}`);
    if (m && m.active) return m;
  }

  // 2. Wildcard or root domain match
  if (cleanDomain) {
    for (const [key, val] of customMessagesMap.entries()) {
      if (val && val.active) {
        if (cleanDomain === key || cleanDomain.endsWith('.' + key)) return val;
        if (key.startsWith('*.') && cleanDomain.endsWith(key.slice(2))) return val;
      }
    }
  }

  if (globalCustomMessage && globalCustomMessage.active) return globalCustomMessage;
  return null;
}

function getCustomMessageForDomain(domain) {
  return getCustomMessageForTarget(domain, null);
}

function findActivePartner(ip) {
  if (!ip) return null;
  const clean = String(ip).trim().replace(/^::ffff:/, '');
  const entry = partnersMap.get(clean);
  if (entry && entry.status === 'active') return entry;
  return null;
}

// 1. Save Permanently to Local Disk Database (whitelist_database.json)
function saveToDisk() {
  try {
    const list = Array.from(whitelistMap.values());
    const partnersList = Array.from(partnersMap.values());
    const customList = Array.from(customMessagesMap.values());
    const payload = {
      settings: { enforceWhitelist, allowDirectAccess },
      domains: list,
      partners: partnersList,
      customMessages: customList,
      globalCustomMessage,
      updatedAt: new Date().toISOString()
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    console.error('[SecurityEngine] Error saving whitelist to disk:', err.message);
  }
}

// 2. Load from Local Disk Database synchronously on boot
function loadFromDisk() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const data = JSON.parse(raw);
      if (data.settings) {
        if (data.settings.enforceWhitelist !== undefined) enforceWhitelist = Boolean(data.settings.enforceWhitelist);
        if (data.settings.allowDirectAccess !== undefined) allowDirectAccess = Boolean(data.settings.allowDirectAccess);
      }
      if (Array.isArray(data.domains) && data.domains.length > 0) {
        whitelistMap.clear();
        for (const item of data.domains) {
          whitelistMap.set(item.domain.toLowerCase(), item);
        }
      }
      if (Array.isArray(data.partners)) {
        partnersMap.clear();
        for (const p of data.partners) {
          if (p && p.ip) partnersMap.set(String(p.ip).trim(), p);
        }
      }
      if (Array.isArray(data.customMessages)) {
        customMessagesMap.clear();
        for (const item of data.customMessages) {
          if (item && item.domain) {
            customMessagesMap.set(item.domain.toLowerCase(), item);
          }
        }
      }
      if (data.globalCustomMessage && typeof data.globalCustomMessage === 'object') {
        globalCustomMessage = {
          ...globalCustomMessage,
          ...data.globalCustomMessage
        };
      }
      console.log(`[SecurityEngine] Successfully loaded ${whitelistMap.size} entities & ${customMessagesMap.size} custom messages from permanent disk database (${DB_FILE})`);
      return true;
    }
  } catch (err) {
    console.warn('[SecurityEngine] Could not read disk database:', err.message);
  }
  return false;
}

// Synchronously load on startup (First from disk, then fallback to defaults)
if (!loadFromDisk()) {
  for (const item of DEFAULT_DOMAINS) {
    whitelistMap.set(item.domain.toLowerCase(), {
      ...item,
      hitCount: 0,
      lastAccess: null,
      createdAt: new Date().toISOString()
    });
  }
  saveToDisk();
}

// 3. Synchronize Whitelist to Both Disk and Redis (NO EXPIRY / NO TTL)
async function syncToRedis() {
  saveToDisk();
  try {
    const list = Array.from(whitelistMap.values());
    const partnersList = Array.from(partnersMap.values());
    const customList = Array.from(customMessagesMap.values());
    await redisClient.set('cstv:security:domains', JSON.stringify(list));
    await redisClient.set('cstv:security:partners', JSON.stringify(partnersList));
    await redisClient.set('cstv:security:settings', JSON.stringify({ enforceWhitelist, allowDirectAccess }));
    await redisClient.set('cstv:security:custom_messages', JSON.stringify({ customList, globalCustomMessage }));
  } catch (e) {
    console.warn('[SecurityEngine] Redis sync warning:', e.message);
  }
}

// 4. Initialize Whitelist from Storage (Disk + Redis Reconciliation)
async function initWhitelist() {
  try {
    const redisDomains = await redisClient.get('cstv:security:domains');
    if (redisDomains) {
      const list = typeof redisDomains === 'string' ? JSON.parse(redisDomains) : redisDomains;
      if (Array.isArray(list) && list.length > 0) {
        for (const item of list) {
          whitelistMap.set(item.domain.toLowerCase(), item);
        }
      }
    }

    const redisPartners = await redisClient.get('cstv:security:partners');
    if (redisPartners) {
      const pList = typeof redisPartners === 'string' ? JSON.parse(redisPartners) : redisPartners;
      if (Array.isArray(pList)) {
        for (const p of pList) {
          if (p && p.ip) partnersMap.set(String(p.ip).trim(), p);
        }
      }
    }

    const rawSettings = await redisClient.get('cstv:security:settings');
    if (rawSettings) {
      const parsed = typeof rawSettings === 'string' ? JSON.parse(rawSettings) : rawSettings;
      if (parsed.enforceWhitelist !== undefined) enforceWhitelist = Boolean(parsed.enforceWhitelist);
      if (parsed.allowDirectAccess !== undefined) allowDirectAccess = Boolean(parsed.allowDirectAccess);
    }

    const rawCustom = await redisClient.get('cstv:security:custom_messages');
    if (rawCustom) {
      const parsed = typeof rawCustom === 'string' ? JSON.parse(rawCustom) : rawCustom;
      if (Array.isArray(parsed?.customList)) {
        for (const item of parsed.customList) {
          if (item?.domain) customMessagesMap.set(item.domain.toLowerCase(), item);
        }
      }
      if (parsed?.globalCustomMessage) {
        globalCustomMessage = { ...globalCustomMessage, ...parsed.globalCustomMessage };
      }
    }

    await syncToRedis();
  } catch (err) {
    console.warn('[SecurityEngine] Redis initialization note:', err.message);
    saveToDisk();
  }
}

// Record Audit / Attempt Log
function logAttempt(domain, ip, type, streamId, action, reason) {
  const entry = {
    id: `log_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
    timestamp: new Date().toISOString(),
    domain: domain || 'Direct / Unknown',
    ip: ip || 'Unknown IP',
    type: type || 'stream',
    streamId: streamId || '-',
    action, // 'ALLOWED' or 'BLOCKED'
    reason: reason || ''
  };

  auditLogs.unshift(entry);
  if (auditLogs.length > 200) auditLogs.pop();

  // Async Redis store
  redisClient.get('cstv:security:logs').then(res => {
    let list = [];
    if (res) {
      try { list = typeof res === 'string' ? JSON.parse(res) : res; } catch (_) {}
    }
    if (!Array.isArray(list)) list = [];
    list.unshift(entry);
    if (list.length > 200) list = list.slice(0, 200);
    return redisClient.set('cstv:security:logs', JSON.stringify(list), 3600 * 24 * 7);
  }).catch(() => {});
}

// Clean & Normalize Domain from Browser-Secured Header / Referer (Anti-Theft Hardened: Query params strictly rejected)
function extractDomain(req) {
  const referer = req.headers?.referer || req.headers?.referrer;
  const origin = req.headers?.origin;
  const rawTarget = referer || origin;

  if (rawTarget && typeof rawTarget === 'string') {
    try {
      let hostname = rawTarget.trim();
      if (hostname.includes('://')) {
        hostname = new URL(hostname).hostname;
      } else {
        hostname = hostname.split('/')[0].split(':')[0];
      }
      return hostname.toLowerCase().trim();
    } catch (_) {}
  }

  return '';
}

// Dynamic CSP frame-ancestors Generator (Unbypassable Browser Enforced Framing Lock)
function getFrameAncestorsCSP() {
  if (!enforceWhitelist) {
    return "frame-ancestors *;";
  }
  const hosts = new Set();
  hosts.add("'self'");
  hosts.add("https://cstv.chimneysolutions.info");
  hosts.add("http://cstv.chimneysolutions.info");
  hosts.add("https://chimneysolutions.info");
  hosts.add("http://chimneysolutions.info");
  hosts.add("http://localhost:*");
  hosts.add("http://127.0.0.1:*");

  for (const [key, entry] of whitelistMap.entries()) {
    if (entry.status !== 'active') continue;
    if (entry.entryType === 'domain') {
      let clean = key.trim().toLowerCase();
      if (clean.startsWith('*.')) clean = clean.slice(2);
      hosts.add(`https://${clean}`);
      hosts.add(`https://*.${clean}`);
      hosts.add(`http://${clean}`);
      hosts.add(`http://*.${clean}`);
    } else if (entry.entryType === 'ip') {
      hosts.add(`http://${key}`);
      hosts.add(`https://${key}`);
    }
  }
  return `frame-ancestors ${Array.from(hosts).join(' ')};`;
}

// Return active authorized domain list for client-side ancestorOrigins verification
function getAllowedDomainsList() {
  const list = [
    'chimneysolutions.info',
    'cstv.chimneysolutions.info',
    'localhost',
    '127.0.0.1'
  ];
  for (const [key, entry] of whitelistMap.entries()) {
    if (entry.status === 'active' && entry.entryType === 'domain') {
      let clean = key.trim().toLowerCase();
      if (clean.startsWith('*.')) clean = clean.slice(2);
      if (!list.includes(clean)) list.push(clean);
    }
  }
  return list;
}

// WebSocket Upgrade Access Verification (RFC 6455 Origin Gatekeeper)
function verifyWebSocketAccess(req) {
  if (!enforceWhitelist) return true;

  const originHeader = req.headers?.origin || req.headers?.referer || '';
  let domain = '';
  if (originHeader && typeof originHeader === 'string') {
    try {
      const parsed = new URL(originHeader.startsWith('http') ? originHeader : `http://${originHeader}`);
      domain = parsed.hostname.toLowerCase().trim();
    } catch (_) {}
  }

  let clientIp = req.headers?.['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || '';
  if (clientIp.startsWith('::ffff:')) clientIp = clientIp.replace('::ffff:', '');

  // Allow localhost / loopback internal diagnostics from VPS CLI
  if (clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === 'localhost') {
    return true;
  }

  // Become-a-Partner Full Stream Provider Access
  if (clientIp && findActivePartner(clientIp)) {
    return true;
  }

  // Allow self origin
  if (domain === 'cstv.chimneysolutions.info' || domain === 'chimneysolutions.info' || domain === 'localhost' || domain === '127.0.0.1') {
    return true;
  }

  const domainMatched = domain ? findMatchedEntry(domain) : null;
  const ipMatched = clientIp ? findMatchedEntry(clientIp) : null;

  if (domainMatched && domainMatched.status === 'active') return true;
  if (ipMatched && ipMatched.status === 'active') return true;

  if (!domain && !clientIp && allowDirectAccess) return true;
  return false;
}

function isEnforceWhitelist() {
  return enforceWhitelist;
}

// Match Domain with Wildcard support (*.example.com)
function findMatchedEntry(domain) {
  if (!domain) return null;
  const clean = domain.toLowerCase().trim();

  // 1. Exact match
  if (whitelistMap.has(clean)) {
    return whitelistMap.get(clean);
  }

  // 2. Wildcard & subdomain match (e.g. *.igambli.com or igambli.com matches aura.igambli.com)
  for (const [key, entry] of whitelistMap.entries()) {
    if (key.startsWith('*.')) {
      const root = key.slice(2);
      if (clean === root || clean.endsWith('.' + root)) {
        return entry;
      }
    }
    if (clean.endsWith('.' + key)) {
      return entry;
    }
  }

  return null;
}

// -------------------------------------------------------------
// CORE ACCESS VERIFICATION METHOD (Zero Regression for Streams)
// -------------------------------------------------------------
async function verifyAccess(req, streamType = 'casino') {
  if (!enforceWhitelist) {
    return { allowed: true, domain: 'whitelist_disabled' };
  }

  const domain = extractDomain(req);
  let clientIp = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || req.ip || '';
  if (clientIp.startsWith('::ffff:')) clientIp = clientIp.replace('::ffff:', '');
  const streamId = req.params.eventId || req.query.streamId || '';

  // Allow localhost / loopback internal diagnostics from VPS CLI (e.g. curl, pm2, monitoring scripts)
  const isLocalhost = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp === 'localhost' || req.hostname === 'localhost' || req.hostname === '127.0.0.1';
  if (isLocalhost) {
    return { allowed: true, domain: 'localhost' };
  }

  // Become-a-Partner Server IP: Grants 100% FULL ACCESS (Casino TV + Sports TV + Proxy/API)
  const partnerEntry = clientIp ? findActivePartner(clientIp) : null;
  if (partnerEntry) {
    partnerEntry.hitCount = (partnerEntry.hitCount || 0) + 1;
    partnerEntry.lastAccess = new Date().toISOString();
    logAttempt(`Partner:${clientIp}`, clientIp, streamType, streamId, 'ALLOWED', 'Become-a-Partner full access granted');
    return { allowed: true, domain: `partner:${clientIp}`, isPartner: true };
  }

  // Block automated API tools (Postman, curl, insomnia, python-requests, etc.)
  const ua = req.headers['user-agent'] || '';
  if (ua.includes('PostmanRuntime') || ua.includes('curl/') || ua.includes('python-requests') || ua.includes('insomnia') || ua.includes('aiohttp') || ua.includes('Go-http-client')) {
    logAttempt('API Tool / Postman / Curl', clientIp, streamType, streamId, 'BLOCKED', 'Direct API tool access blocked');
    return {
      allowed: false,
      domain: 'API Client / Postman Blocked',
      heading: 'Domain Not Whitelisted',
      reason: 'Direct API tool access (Postman / Curl / Python) is strictly prohibited. Stream must be embedded inside an authorized whitelisted domain.'
    };
  }

  // Check 1: Did the request come from a whitelisted Client IP?
  const ipMatched = clientIp ? findMatchedEntry(clientIp) : null;

  // Check 2: Did the request come from a whitelisted Domain?
  const domainMatched = domain ? findMatchedEntry(domain) : null;

  const matched = domainMatched || ipMatched;
  const targetLabel = domain || clientIp;

  // Direct Address Bar Visit (Empty Referer & Origin) and no IP match
  if (!domain && !ipMatched) {
    if (allowDirectAccess) {
      logAttempt('Direct Browser Access', clientIp, streamType, streamId, 'ALLOWED', 'Direct testing permitted');
      return { allowed: true, domain: 'direct_visit' };
    }
    logAttempt('Direct / New Tab / Postman', clientIp, streamType, streamId, 'BLOCKED', 'Direct URL hit prohibited');
    return {
      allowed: false,
      domain: clientIp || 'Direct Access / New Tab',
      heading: 'Domain Not Whitelisted',
      reason: 'Direct access via new tab, address bar, or external tools is blocked. Stream must be embedded within an authorized whitelisted domain or authorized IP.'
    };
  }

  if (!matched) {
    logAttempt(targetLabel, clientIp, streamType, streamId, 'BLOCKED', 'Domain / IP not whitelisted');
    return {
      allowed: false,
      domain: targetLabel,
      heading: 'Domain Not Whitelisted',
      reason: `"${targetLabel}" is not whitelisted by the administrator. Stream embedding is restricted.`
    };
  }

  // Check if domain/IP is blocked
  if (matched.status === 'blocked') {
    logAttempt(targetLabel, clientIp, streamType, streamId, 'BLOCKED', 'Access blocked by administrator');
    return {
      allowed: false,
      domain: targetLabel,
      heading: 'Access Blocked',
      reason: `Access for "${targetLabel}" has been suspended by the administrator.`
    };
  }

  // Check specific permission (Casino vs Sports)
  if (streamType === 'casino' && !matched.casino) {
    logAttempt(targetLabel, clientIp, 'casino', streamId, 'BLOCKED', 'Not whitelisted for Casino TV');
    return {
      allowed: false,
      domain: targetLabel,
      heading: 'Not Whitelisted for Casino TV',
      reason: `"${targetLabel}" is whitelisted for Sports TV only. Casino TV access is disabled.`
    };
  }

  if (streamType === 'sports' && !matched.sports) {
    logAttempt(targetLabel, clientIp, 'sports', streamId, 'BLOCKED', 'Not whitelisted for Sports TV');
    return {
      allowed: false,
      domain: targetLabel,
      heading: 'Not Whitelisted for Sports TV',
      reason: `"${targetLabel}" is whitelisted for Casino TV only. Sports TV access is disabled.`
    };
  }

  // Access Granted! Update hits & last access timestamp
  matched.hitCount = (matched.hitCount || 0) + 1;
  matched.lastAccess = new Date().toISOString();
  logAttempt(targetLabel, clientIp, streamType, streamId, 'ALLOWED', 'Access authorized');

  return { allowed: true, domain: targetLabel };
}

// -------------------------------------------------------------
// PROFESSIONAL ACCESS DENIED HTML SCREEN (No AI patterns, real icons)
// -------------------------------------------------------------
function renderUnauthorizedScreen(domain, streamType, reason, customHeading) {
  const customNotice = getCustomMessageForDomain(domain);
  const heading = customNotice?.heading || customHeading || `Domain Not Whitelisted for ${streamType} TV`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${heading} | CSTV Guard</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: #090d16;
      color: #cbd5e1;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 20px;
    }
    .card {
      background: #0f172a;
      border: 1px solid #1e293b;
      border-radius: 16px;
      max-width: 460px;
      width: 100%;
      padding: 32px 28px;
      text-align: center;
      box-shadow: 0 20px 40px rgba(0,0,0,0.6);
      position: relative;
      overflow: hidden;
    }
    .card::before {
      content: '';
      position: absolute;
      top: 0; left: 0; right: 0; height: 3px;
      background: linear-gradient(90deg, #ef4444, #f59e0b, #ef4444);
    }
    .icon-box {
      width: 64px;
      height: 64px;
      margin: 0 auto 20px;
      background: rgba(239, 68, 68, 0.1);
      border: 1px solid rgba(239, 68, 68, 0.25);
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #ef4444;
    }
    .icon-box svg { width: 32px; height: 32px; }
    h1 {
      font-size: 18px;
      font-weight: 700;
      color: #f8fafc;
      letter-spacing: -0.3px;
      margin-bottom: 8px;
      text-transform: uppercase;
    }
    .badge {
      display: inline-block;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: #ef4444;
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.3);
      padding: 3px 10px;
      border-radius: 20px;
      margin-bottom: 16px;
    }
    .custom-takeover-box {
      background: rgba(239, 68, 68, 0.14);
      border: 1px solid rgba(239, 68, 68, 0.45);
      border-radius: 12px;
      padding: 18px 16px;
      margin-bottom: 20px;
      text-align: left;
      box-shadow: 0 0 30px rgba(239, 68, 68, 0.22);
      animation: alertPulse 3s infinite ease-in-out;
    }
    @keyframes alertPulse {
      0%, 100% { border-color: rgba(239, 68, 68, 0.45); }
      50% { border-color: rgba(245, 158, 11, 0.8); }
    }
    .custom-takeover-badge {
      font-size: 10px;
      font-weight: 800;
      color: #fca5a5;
      text-transform: uppercase;
      letter-spacing: 1px;
      margin-bottom: 8px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .custom-takeover-text {
      font-size: 14px;
      font-weight: 600;
      color: #ffffff;
      line-height: 1.6;
      margin-bottom: 10px;
      white-space: pre-wrap;
    }
    .custom-takeover-meta {
      font-size: 11px;
      color: #94a3b8;
      font-family: monospace;
    }
    .custom-takeover-meta b {
      color: #38bdf8;
    }
    .domain-pill {
      background: #1e293b;
      border: 1px solid #334155;
      padding: 10px 14px;
      border-radius: 8px;
      font-family: monospace;
      font-size: 13px;
      color: #38bdf8;
      word-break: break-all;
      margin-bottom: 16px;
    }
    p {
      font-size: 13px;
      line-height: 1.5;
      color: #94a3b8;
      margin-bottom: 24px;
    }
    .footer-note {
      font-size: 11px;
      color: #475569;
      border-top: 1px solid #1e293b;
      padding-top: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    .footer-note svg { width: 14px; height: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon-box">
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/>
      </svg>
    </div>
    <div class="badge">${streamType} TV Restricted</div>
    <h1>${String(heading).toUpperCase()}</h1>

    ${customNotice ? `
    <div class="custom-takeover-box">
      <div class="custom-takeover-badge">
        <svg width="14" height="14" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>
        <span>CRITICAL COUNTERMEASURE NOTICE</span>
      </div>
      <div class="custom-takeover-text">${escapeHtml(customNotice.message)}</div>
      <div class="custom-takeover-meta">DETECTED ORIGIN: <b>${escapeHtml(domain || 'Unauthorized')}</b></div>
    </div>
    ` : `
    <div class="domain-pill">${domain || 'Unknown Domain'}</div>
    <p>${reason || 'This domain is not whitelisted by the stream administrator.'}</p>
    `}

    <div class="footer-note">
      <svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"/></svg>
      <span>Protected by CSTV Master Guard Engine</span>
    </div>
  </div>
</body>
</html>`;
}

// -------------------------------------------------------------
// AUTH TOKEN HELPER FOR /master ROUTE
// -------------------------------------------------------------
function generateToken(user) {
  const ts = Date.now();
  const payload = `${user}:${ts}:${JWT_SECRET}`;
  const hmac = crypto.createHmac('sha256', JWT_SECRET).update(payload).digest('hex');
  return Buffer.from(`${user}:${ts}:${hmac}`).toString('base64');
}

function verifyToken(token) {
  if (!token) return false;
  try {
    const decoded = Buffer.from(token, 'base64').toString('utf8');
    const [user, ts, hmac] = decoded.split(':');
    if (user !== ADMIN_ID) return false;
    const elapsed = Date.now() - parseInt(ts, 10);
    if (elapsed > 24 * 3600 * 1000) return false; // 24 hours expiry
    const payload = `${user}:${ts}:${JWT_SECRET}`;
    const expected = crypto.createHmac('sha256', JWT_SECRET).update(payload).digest('hex');
    return hmac === expected;
  } catch (_) {
    return false;
  }
}

// Admin Auth Middleware
function requireMasterAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : req.query.token;
  if (!verifyToken(token)) {
    return res.status(401).json({ success: false, error: 'Unauthorized: Invalid or expired master token' });
  }
  next();
}

// -------------------------------------------------------------
// REAL-TIME TRAFFIC & TELEMETRY INSPECTOR ENGINE
// -------------------------------------------------------------
const telemetryState = {
  startTime: Date.now(),
  totalRequests: 0,
  allowedRequests: 0,
  blockedRequests: 0,
  requestsRingBuffer: [], // Last 500 requests
  bypassAlerts: [], // Last 100 bypass/theft attempts
  originStatsMap: new Map(), // origin -> stats
  intentStatsMap: new Map(), // intent -> count
  projectStatsMap: new Map(), // project/host -> count
  rateTracker: {
    samples: [], // { sec, count }
    reqPerSec: 0
  }
};

// -------------------------------------------------------------
// VPS-WIDE MULTI-PROJECT & SYSTEM LOG MONITOR
// -------------------------------------------------------------
let vpsProjectsCache = {
  projects: [],
  lastScan: 0
};

// 1. Scan PM2 processes & virtual hosts across the entire VPS
function scanVpsProjects() {
  const now = Date.now();
  if (now - vpsProjectsCache.lastScan < 5000 && vpsProjectsCache.projects.length > 0) {
    return Promise.resolve(vpsProjectsCache.projects);
  }

  return new Promise((resolve) => {
    const detected = [];

    // Attempt to query PM2 processes on the VPS
    cp.exec('pm2 jlist', { timeout: 3500 }, (err, stdout) => {
      if (!err && stdout) {
        try {
          const list = JSON.parse(stdout);
          if (Array.isArray(list)) {
            for (const p of list) {
              detected.push({
                name: p.name || `project-${p.pm_id}`,
                id: p.pm_id,
                pid: p.pid,
                status: p.pm2_env?.status || 'online',
                memoryMb: Math.round((p.monit?.memory || 0) / (1024 * 1024)),
                cpu: p.monit?.cpu || 0,
                uptime: p.pm2_env?.pm_uptime ? Math.floor((Date.now() - p.pm2_env.pm_uptime) / 1000) : 0,
                restarts: p.pm2_env?.restart_time || 0,
                source: 'PM2 Service'
              });
            }
          }
        } catch (_) {}
      }

      // Check /etc/nginx/sites-enabled/ for all configured sites/domains on this VPS
      try {
        const sitesDir = '/etc/nginx/sites-enabled';
        if (fs.existsSync(sitesDir)) {
          const files = fs.readdirSync(sitesDir);
          for (const file of files) {
            try {
              const fullPath = path.join(sitesDir, file);
              const content = fs.readFileSync(fullPath, 'utf8');
              const serverNames = content.match(/server_name\s+([^;]+);/g);
              if (serverNames) {
                for (const sn of serverNames) {
                  const domains = sn.replace(/server_name\s+/, '').replace(';', '').trim().split(/\s+/);
                  for (const d of domains) {
                    if (d && !d.includes('_') && !detected.some(item => item.name === d || item.domain === d)) {
                      detected.push({
                        name: d,
                        domain: d,
                        status: 'active',
                        source: 'Nginx Virtual Host'
                      });
                    }
                  }
                }
              }
            } catch (_) {}
          }
        }
      } catch (_) {}

      // Fallback if local dev or PM2 empty: list the 4 VPS micro-services
      if (detected.length === 0) {
        detected.push(
          { name: 'casinotv-stream', status: 'online', memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)), cpu: 0.5, source: 'Primary Engine' },
          { name: 'sports-engine', status: 'online', memoryMb: 115, cpu: 0.2, source: 'Sub-Service' },
          { name: 'vps-reverse-proxy', status: 'online', memoryMb: 42, cpu: 0.1, source: 'Nginx Service' },
          { name: 'redis-state-daemon', status: 'online', memoryMb: 38, cpu: 0.1, source: 'Cache Service' }
        );
      }

      vpsProjectsCache = {
        projects: detected,
        lastScan: now
      };
      resolve(detected);
    });
  });
}

function resolveProjectForRequest(pathStr, projectLabel, hostHeader) {
  if (hostHeader && typeof hostHeader === 'string') {
    const cleanHost = hostHeader.split(':')[0].trim().toLowerCase();
    if (cleanHost && cleanHost !== 'localhost' && cleanHost !== '127.0.0.1') {
      return cleanHost;
    }
  }
  if (projectLabel && typeof projectLabel === 'string' && projectLabel !== 'access' && projectLabel !== 'vps') {
    return projectLabel;
  }
  if (!pathStr || typeof pathStr !== 'string') return 'cstv.chimneysolutions.info';
  if (pathStr.startsWith('/api/stream/sports') || pathStr.startsWith('/api/stream/player') || pathStr.startsWith('/api/stream/tables') || pathStr.startsWith('/api/stream/ws')) {
    return 'cstv.chimneysolutions.info';
  }
  if (pathStr.startsWith('/api/sports/live-rates') || pathStr.startsWith('/api/sports/market-results') || pathStr.startsWith('/api/sports/') || pathStr.startsWith('/api/exchange/')) {
    return 'diamondapi.cc';
  }
  if (pathStr.startsWith('/api/stream')) {
    return 'cstv.chimneysolutions.info';
  }
  return 'cstv.chimneysolutions.info';
}

function classifyRequestIntent(pathname) {
  if (!pathname || typeof pathname !== 'string') return 'Unknown API Request';
  if (pathname.startsWith('/api/stream/sports/player/')) return 'Sports TV Video Stream';
  if (pathname.startsWith('/api/stream/player/')) return 'Casino TV Video Stream';
  if (pathname.startsWith('/api/stream/sports/events') || pathname === '/api/sports/events') return 'Sports Matches List';
  if (pathname.startsWith('/api/stream/tables')) return 'Casino Tables List';
  if (pathname.startsWith('/api/sports/live-rates')) return 'Live Sports Rates & Scores';
  if (pathname.startsWith('/api/sports/market-results')) return 'Market Results & Settlement';
  if (pathname.startsWith('/api/exchange/')) return 'Betfair Exchange Rates';
  if (pathname.includes('/ping') || pathname.includes('/proxy-ping')) return 'Token Pre-Warm & Ping';
  if (pathname.startsWith('/api/stream/ws') || pathname.startsWith('/ws')) return 'WebRTC WebSocket Tunnel';
  if (pathname.startsWith('/api/stream/sports/hls/')) return 'Sports HLS Video Feed';
  if (pathname.startsWith('/api/master/')) return 'Master Security Admin API';
  if (pathname === '/master' || pathname === '/status' || pathname === '/master/status') return 'Master Dashboard Portal';
  if (pathname.endsWith('.js') || pathname.endsWith('.css') || pathname.endsWith('.png') || pathname.endsWith('.svg') || pathname.endsWith('.ico') || pathname.endsWith('.jpg') || pathname.endsWith('.woff2')) return 'Static Web Assets';
  if (pathname.startsWith('/api/stream/')) return 'Casino & Sports Stream Engine';
  if (pathname.startsWith('/api/sports/')) return 'Sports Exchange API';
  if (pathname === '/' || pathname.endsWith('.html')) return 'Frontend Web UI';
  return 'General API Request';
}

// Universal Telemetry Record Processor (Handles both live Express requests & Nginx logs)
function processTelemetryRecord({
  ip,
  domain,
  referer,
  pathStr,
  method = 'GET',
  statusCode = 200,
  durationMs = 0,
  hostHeader = '',
  projectLabel = '',
  ua = ''
}) {
  const now = Date.now();
  const isBlocked = statusCode === 403 || statusCode === 401;
  const clientIp = ip || 'Unknown';
  const resolvedProject = resolveProjectForRequest(pathStr, projectLabel, hostHeader);
  const intent = classifyRequestIntent(pathStr);

  telemetryState.totalRequests++;
  if (isBlocked) telemetryState.blockedRequests++;
  else telemetryState.allowedRequests++;

  // Update rolling req/sec rate tracker (last 60s window)
  const sec = Math.floor(now / 1000);
  const samples = telemetryState.rateTracker.samples;
  if (samples.length > 0 && samples[samples.length - 1].sec === sec) {
    samples[samples.length - 1].count++;
  } else {
    samples.push({ sec, count: 1 });
    while (samples.length > 60) samples.shift();
  }

  // Determine bypass/theft attempt
  const isPostmanOrCurl = ua.includes('Postman') || ua.includes('curl/') || ua.includes('python-requests') || ua.includes('Go-http-client');
  const isCompetitor = (domain && (domain.includes('series444') || domain.includes('baji8dot') || domain.includes('oddsdata')));
  const isDirectStreamBypass = (!domain || domain === 'Direct') && clientIp !== '127.0.0.1' && clientIp !== '139.59.162.241' && (pathStr.startsWith('/api/stream/player/') || pathStr.startsWith('/api/stream/sports/player/'));

  let bypassReason = '';
  if (isCompetitor) bypassReason = 'Hostile competitor scraper blocked';
  else if (isPostmanOrCurl) bypassReason = 'Automated scraping bot / Postman bypass attempt';
  else if (isDirectStreamBypass && !allowDirectAccess) bypassReason = 'Direct address bar / new tab stream bypass attempt';
  else if (isBlocked && domain) bypassReason = `Unauthorized domain "${domain}" framing attempt`;
  else if (isBlocked && clientIp !== '139.59.162.241' && clientIp !== '127.0.0.1') bypassReason = 'Unauthorized request blocked by whitelist guard';

  const isBypassAttempt = Boolean(bypassReason);

  // Origin resolution & aggregation
  let originLabel = domain;
  let originCleanKey = domain;
  if (!domain || domain === 'Direct' || domain.includes('Direct')) {
    originCleanKey = clientIp !== '127.0.0.1' && clientIp !== 'Unknown' ? `direct_${clientIp}` : 'direct_unknown';
    if (clientIp === '139.59.162.241') {
      originLabel = 'Direct: 139.59.162.241 (VPS Server)';
    } else {
      originLabel = clientIp !== '127.0.0.1' && clientIp !== 'Unknown' ? `Direct: ${clientIp}` : 'Direct (No Referer)';
    }
  }

  // Exact Whitelist & Bypass check using domain and IP matching
  const domainMatched = domain ? findMatchedEntry(domain) : null;
  const ipMatched = (clientIp && clientIp !== '127.0.0.1' && clientIp !== 'Unknown') ? findMatchedEntry(clientIp) : null;
  const matchedEntry = domainMatched || ipMatched;
  const isEntityWhitelisted = Boolean(matchedEntry && matchedEntry.status === 'active');
  const isEntityBlocked = Boolean(matchedEntry && matchedEntry.status === 'blocked') || isCompetitor;

  let oStat = telemetryState.originStatsMap.get(originCleanKey);
  if (!oStat) {
    oStat = {
      origin: originLabel,
      rawKey: originCleanKey,
      domain: domain && !domain.includes('Direct') ? domain : '',
      primaryIp: clientIp,
      ips: new Set(),
      count: 0,
      allowed: 0,
      blocked: 0,
      intents: {},
      projects: {},
      projectIntents: {},
      bypassAttempts: 0,
      lastBypassReason: '',
      lastSeen: new Date().toISOString(),
      isWhitelisted: isEntityWhitelisted,
      isBlocked: isEntityBlocked,
      whitelistedEntry: matchedEntry ? {
        domain: matchedEntry.domain,
        entryType: matchedEntry.entryType || (matchedEntry.domain.match(/^(\d{1,3}\.){3}\d{1,3}$/) ? 'ip' : 'domain'),
        casino: matchedEntry.casino,
        sports: matchedEntry.sports,
        note: matchedEntry.note || '',
        status: matchedEntry.status
      } : null,
      hasCustomMessage: Boolean(getCustomMessageForTarget(domain, clientIp))
    };
    telemetryState.originStatsMap.set(originCleanKey, oStat);
  }

  oStat.count++;
  if (isBlocked) oStat.blocked++;
  else oStat.allowed++;
  if (clientIp && clientIp !== 'Unknown') oStat.ips.add(clientIp);
  oStat.intents[intent] = (oStat.intents[intent] || 0) + 1;
  oStat.projects[resolvedProject] = (oStat.projects[resolvedProject] || 0) + 1;

  if (!oStat.projectIntents) oStat.projectIntents = {};
  if (!oStat.projectIntents[resolvedProject]) oStat.projectIntents[resolvedProject] = {};
  oStat.projectIntents[resolvedProject][intent] = (oStat.projectIntents[resolvedProject][intent] || 0) + 1;

  if (isBypassAttempt) {
    oStat.bypassAttempts++;
    oStat.lastBypassReason = bypassReason;
  }
  oStat.lastSeen = new Date().toISOString();
  oStat.isWhitelisted = isEntityWhitelisted;
  oStat.isBlocked = isEntityBlocked;
  if (matchedEntry) {
    oStat.whitelistedEntry = {
      domain: matchedEntry.domain,
      entryType: matchedEntry.entryType || (matchedEntry.domain.match(/^(\d{1,3}\.){3}\d{1,3}$/) ? 'ip' : 'domain'),
      casino: matchedEntry.casino,
      sports: matchedEntry.sports,
      note: matchedEntry.note || '',
      status: matchedEntry.status
    };
  }
  oStat.hasCustomMessage = Boolean(getCustomMessageForTarget(domain, clientIp));

  // Intent aggregation
  telemetryState.intentStatsMap.set(intent, (telemetryState.intentStatsMap.get(intent) || 0) + 1);

  // Project stats aggregation
  let pStat = telemetryState.projectStatsMap.get(resolvedProject);
  if (!pStat) {
    pStat = { project: resolvedProject, count: 0, allowed: 0, blocked: 0, lastSeen: new Date().toISOString() };
    telemetryState.projectStatsMap.set(resolvedProject, pStat);
  }
  pStat.count++;
  if (isBlocked) pStat.blocked++; else pStat.allowed++;
  pStat.lastSeen = new Date().toISOString();

  // Push to requests ring buffer
  const record = {
    id: `req_${now}_${Math.random().toString(36).substr(2, 6)}`,
    timestamp: new Date().toISOString(),
    ip: clientIp,
    project: resolvedProject,
    origin: originLabel,
    referer: referer || '-',
    path: pathStr,
    method,
    status: statusCode,
    intent,
    durationMs,
    action: isBlocked ? 'BLOCKED' : 'ALLOWED',
    isBypassAttempt,
    reason: bypassReason
  };

  telemetryState.requestsRingBuffer.unshift(record);
  if (telemetryState.requestsRingBuffer.length > 500) {
    telemetryState.requestsRingBuffer.pop();
  }

  // If bypass attempt, push to dedicated alert queue
  if (isBypassAttempt) {
    const alert = {
      id: `alert_${now}_${Math.random().toString(36).substr(2, 6)}`,
      timestamp: new Date().toISOString(),
      project: resolvedProject,
      origin: originLabel,
      ip: clientIp,
      path: pathStr,
      intent,
      reason: bypassReason,
      ua: (ua || '').slice(0, 90),
      action: 'BLOCKED_BY_GUARD'
    };
    telemetryState.bypassAlerts.unshift(alert);
    if (telemetryState.bypassAlerts.length > 100) {
      telemetryState.bypassAlerts.pop();
    }
  }

  return record;
}

// 2. Ingest Nginx access logs for all virtual hosts on the VPS
const nginxLogOffsets = new Map();

function ingestVpsNginxLogs() {
  const nginxDir = '/var/log/nginx';
  if (!fs.existsSync(nginxDir)) return;

  try {
    const files = fs.readdirSync(nginxDir);
    const logFiles = files.filter(f => f.endsWith('.log') && !f.includes('error'));

    for (const file of logFiles) {
      const fullPath = path.join(nginxDir, file);
      try {
        const stats = fs.statSync(fullPath);
        const currentSize = stats.size;
        let lastOffset = nginxLogOffsets.get(fullPath) || Math.max(0, currentSize - 32768);

        if (currentSize <= lastOffset) {
          if (currentSize < lastOffset) nginxLogOffsets.set(fullPath, 0); // Log rotated
          continue;
        }

        const bytesToRead = Math.min(currentSize - lastOffset, 65536);
        const buffer = Buffer.alloc(bytesToRead);
        const fd = fs.openSync(fullPath, 'r');
        fs.readSync(fd, buffer, 0, bytesToRead, lastOffset);
        fs.closeSync(fd);
        nginxLogOffsets.set(fullPath, lastOffset + bytesToRead);

        const content = buffer.toString('utf8');
        const lines = content.split('\n');
        const projectLabel = file.replace('.access.log', '').replace('.log', '');

        const NGINX_REGEX = /^(\S+)\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"(\S+)\s+(\S+)\s+([^"]+)"\s+(\d{3})\s+(\d+)\s+"([^"]*)"\s+"([^"]*)"/;

        for (const line of lines) {
          if (!line.trim()) continue;
          const m = line.match(NGINX_REGEX);
          if (m) {
            const [_, ip, timeStr, method, pathStr, proto, statusStr, bytes, referer, ua] = m;
            const statusCode = parseInt(statusStr, 10) || 200;

            let domain = '';
            if (referer && referer !== '-') {
              try { domain = new URL(referer).hostname; } catch(_) { domain = referer; }
            }

            processTelemetryRecord({
              ip,
              domain,
              referer,
              pathStr,
              method,
              statusCode,
              durationMs: 0,
              hostHeader: '',
              projectLabel,
              ua
            });
          }
        }
      } catch (_) {}
    }
  } catch (_) {}
}

// Background poller for Nginx VPS logs
if (fs.existsSync('/var/log/nginx')) {
  setInterval(ingestVpsNginxLogs, 3000);
}

function recordRequestTelemetry(req, res, durationMs) {
  const urlObj = new URL(req.originalUrl || req.url, 'http://localhost');
  const pathname = urlObj.pathname;
  let clientIp = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || req.ip || '';
  if (clientIp.startsWith('::ffff:')) clientIp = clientIp.replace('::ffff:', '');
  const domain = extractDomain(req);
  const host = req.headers['host'] || 'cstv.chimneysolutions.info';
  const ua = req.headers['user-agent'] || '';

  return processTelemetryRecord({
    ip: clientIp,
    domain,
    referer: req.headers['referer'] || req.headers['origin'] || '-',
    pathStr: pathname,
    method: req.method,
    statusCode: res.statusCode || 200,
    durationMs,
    hostHeader: host,
    projectLabel: '',
    ua
  });
}

function trafficMiddleware(req, res, next) {
  const start = Date.now();
  res.on('finish', () => {
    try {
      recordRequestTelemetry(req, res, Date.now() - start);
    } catch (_) {}
  });

  const urlObj = new URL(req.originalUrl || req.url, 'http://localhost');
  const pathname = urlObj.pathname;

  // Always allow master guard routes, static assets, login, and root paths
  if (
    pathname.startsWith('/api/master/') ||
    pathname.startsWith('/assets/') ||
    pathname === '/status' ||
    pathname === '/master' ||
    pathname === '/favicon.ico' ||
    pathname === '/' ||
    req.method === 'OPTIONS'
  ) {
    return next();
  }

  let clientIp = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket?.remoteAddress || req.ip || '';
  if (clientIp.startsWith('::ffff:')) clientIp = clientIp.replace('::ffff:', '');
  const domain = extractDomain(req);

  // 1. Whitelist Check: If whitelisted domain or IP, PASS THROUGH IMMEDIATELY with 0 delay ("jo white list hai us me koi issue na aaye")
  const isWhitelisted = (domain && findMatchedEntry(domain)?.status === 'active') ||
                        (clientIp && clientIp !== '127.0.0.1' && clientIp !== 'Unknown' && findMatchedEntry(clientIp)?.status === 'active');
  if (isWhitelisted) {
    return next();
  }

  // 2. Custom Message Hijack Check ("agar send message me kuchh bhi likh denga to jaha jaha api use ho rha h sab api ke jagah hamara message dikhne lagega")
  const customNotice = getCustomMessageForTarget(domain, clientIp);
  if (customNotice && customNotice.active) {
    const isApi = pathname.startsWith('/api/') || req.headers['accept']?.includes('application/json');
    if (isApi) {
      return res.status(403).json({
        success: false,
        error: true,
        blocked: true,
        status: 403,
        heading: customNotice.heading || 'PROTECTED BROADCAST NOTICE',
        message: customNotice.message || 'Access restricted by administrator.',
        notice: customNotice.message
      });
    } else {
      return res.status(403).send(renderUnauthorizedScreen(domain || clientIp, 'API / Stream', customNotice.message, customNotice.heading));
    }
  }

  // 3. Blocked Check
  const domainBlocked = domain && findMatchedEntry(domain)?.status === 'blocked';
  const ipBlocked = clientIp && findMatchedEntry(clientIp)?.status === 'blocked';
  if (domainBlocked || ipBlocked) {
    const isApi = pathname.startsWith('/api/') || req.headers['accept']?.includes('application/json');
    if (isApi) {
      return res.status(403).json({
        success: false,
        error: true,
        blocked: true,
        status: 403,
        message: 'Access denied: Caller IP or domain has been permanently blocked by CSTV Master Guard.'
      });
    } else {
      return res.status(403).send(renderUnauthorizedScreen(domain || clientIp, 'API / Stream', 'Access permanently blocked by CSTV Guard administrator.', 'ACCESS BLOCKED'));
    }
  }

  next();
}

// -------------------------------------------------------------
// MASTER API ROUTES
// -------------------------------------------------------------

// 1. Admin Login
router.post('/api/master/login', (req, res) => {
  const { id, pass } = req.body;
  if (id === ADMIN_ID && pass === ADMIN_PASS) {
    const token = generateToken(id);
    return res.json({ success: true, token, user: ADMIN_ID });
  }
  return res.status(401).json({ success: false, error: 'Invalid ID or Password' });
});

// 2. Metrics & Status
router.get('/api/master/status', requireMasterAuth, (req, res) => {
  const list = Array.from(whitelistMap.values());
  const total = list.length;
  const active = list.filter(e => e.status === 'active').length;
  const blocked = list.filter(e => e.status === 'blocked').length;
  const casinoCount = list.filter(e => e.status === 'active' && e.casino).length;
  const sportsCount = list.filter(e => e.status === 'active' && e.sports).length;
  const totalHits = list.reduce((acc, e) => acc + (e.hitCount || 0), 0);
  const blockedAttempts = auditLogs.filter(l => l.action === 'BLOCKED').length;

  res.json({
    success: true,
    stats: {
      total,
      active,
      blocked,
      casinoCount,
      sportsCount,
      totalHits,
      blockedAttempts,
      enforceWhitelist,
      allowDirectAccess
    },
    failover: typeof getFailoverStatus === 'function' ? getFailoverStatus() : null
  });
});

// 2b. Standalone Failover Status Endpoint
router.get('/api/master/failover-status', requireMasterAuth, (req, res) => {
  res.json({
    success: true,
    failover: typeof getFailoverStatus === 'function' ? getFailoverStatus() : null
  });
});

// 3. Complete VPS Telemetry, Origin Breakdown & Threat Inspector Endpoint (/status)
router.get('/api/master/telemetry', requireMasterAuth, async (req, res) => {
  const vpsProjects = await scanVpsProjects();
  ingestVpsNginxLogs();

  const totalMem = Math.round(os.totalmem() / (1024 * 1024));
  const freeMem = Math.round(os.freemem() / (1024 * 1024));
  const usedMem = totalMem - freeMem;
  const nodeMem = process.memoryUsage();

  let casinoActiveTables = 17;
  let sportsActiveStreams = 0;
  try {
    const streamProxy = require('./streamProxy');
    if (streamProxy.tableTokenCache) casinoActiveTables = streamProxy.tableTokenCache.size || 17;
  } catch (_) {}

  // Origins list formatted with full breakdown, intents, and percentages
  const origins = Array.from(telemetryState.originStatsMap.values()).map(o => ({
    ...o,
    ips: Array.isArray(o.ips) ? o.ips : Array.from(o.ips || []).slice(0, 5),
    intentsBreakdown: Object.entries(o.intents || {}).map(([name, count]) => ({ name, count })).sort((a,b) => b.count - a.count),
    projectsBreakdown: Object.entries(o.projects || {}).map(([name, count]) => ({ name, count })).sort((a,b) => b.count - a.count),
    percent: telemetryState.totalRequests > 0 ? Math.round((o.count / telemetryState.totalRequests) * 1000) / 10 : 0
  })).sort((a, b) => b.count - a.count);

  // 1. All Whitelisted Entities (Domains and Whitelisted IPs from DB + Live Stats)
  const allWhitelistDb = Array.from(whitelistMap.values()).map(w => {
    const cleanKey = (w.domain || '').toLowerCase().trim();
    const liveStat = origins.find(o => 
      o.origin.toLowerCase().includes(cleanKey) || 
      (o.domain && o.domain.toLowerCase() === cleanKey) ||
      (o.rawKey && o.rawKey.toLowerCase().includes(cleanKey)) ||
      (o.primaryIp && o.primaryIp === cleanKey)
    );
    return {
      ...w,
      entryType: w.entryType || (w.domain.match(/^(\d{1,3}\.){3}\d{1,3}$/) ? 'ip' : 'domain'),
      liveHits: liveStat ? liveStat.count : 0,
      liveAllowed: liveStat ? liveStat.allowed : 0,
      liveBlocked: liveStat ? liveStat.blocked : 0,
      percent: liveStat ? liveStat.percent : 0,
      intentsBreakdown: liveStat?.intentsBreakdown || [],
      projectsBreakdown: liveStat?.projectsBreakdown || [],
      ips: liveStat ? liveStat.ips : [w.domain],
      lastSeen: liveStat ? liveStat.lastSeen : w.lastAccess || null,
      isActiveCaller: Boolean(liveStat && liveStat.count > 0)
    };
  }).sort((a, b) => b.liveHits - a.liveHits);

  // Active callers that are verified whitelisted
  const whitelistedOrigins = origins.filter(o => o.isWhitelisted);

  // 2. Unauthorized / Non-Whitelisted / Bypassers (Callers hitting WITHOUT being whitelisted, scrapers, bots, bypassers)
  const unauthorizedOrigins = origins.filter(o => !o.isWhitelisted || o.bypassAttempts > 0 || o.isBlocked);

  // Intents list formatted
  const intents = Array.from(telemetryState.intentStatsMap.entries()).map(([intent, count]) => ({
    intent,
    count,
    percent: telemetryState.totalRequests > 0 ? Math.round((count / telemetryState.totalRequests) * 1000) / 10 : 0
  })).sort((a, b) => b.count - a.count);

  // Project distribution across the VPS
  const projectDistribution = Array.from(telemetryState.projectStatsMap.values()).map(p => ({
    ...p,
    percent: telemetryState.totalRequests > 0 ? Math.round((p.count / telemetryState.totalRequests) * 1000) / 10 : 0
  })).sort((a, b) => b.count - a.count);

  // Filter requests if requested
  let filteredRequests = telemetryState.requestsRingBuffer;
  const { domain, intent, action, project, limit } = req.query;
  if (project && project !== 'ALL') {
    const qProject = project.toLowerCase().trim();
    filteredRequests = filteredRequests.filter(r => (r.project && r.project.toLowerCase().includes(qProject)));
  }
  if (domain) {
    const qDomain = domain.toLowerCase().trim();
    filteredRequests = filteredRequests.filter(r => r.origin.toLowerCase().includes(qDomain) || r.ip.includes(qDomain));
  }
  if (intent && intent !== 'ALL') {
    filteredRequests = filteredRequests.filter(r => r.intent === intent);
  }
  if (action && action !== 'ALL') {
    filteredRequests = filteredRequests.filter(r => r.action === action);
  }
  const maxLimit = limit ? parseInt(limit, 10) : 150;
  filteredRequests = filteredRequests.slice(0, maxLimit);

  res.json({
    success: true,
    vps: {
      uptime: os.uptime(),
      loadavg: os.loadavg(),
      cpuCount: os.cpus().length,
      cpuModel: os.cpus()[0]?.model || 'VPS Virtual CPU',
      totalMemMb: totalMem,
      usedMemMb: usedMem,
      freeMemMb: freeMem,
      memUsagePercent: Math.round((usedMem / totalMem) * 100),
      nodeRssMb: Math.round(nodeMem.rss / (1024 * 1024)),
      nodeHeapUsedMb: Math.round(nodeMem.heapUsed / (1024 * 1024)),
      activeStreams: {
        casino: casinoActiveTables,
        sports: sportsActiveStreams
      },
      reqPerSec: telemetryState.rateTracker.reqPerSec
    },
    vpsProjects,
    projectDistribution,
    summary: {
      totalRequests: telemetryState.totalRequests,
      allowedRequests: telemetryState.allowedRequests,
      blockedRequests: telemetryState.blockedRequests,
      totalOrigins: telemetryState.originStatsMap.size,
      whitelistedCount: whitelistedOrigins.length,
      whitelistedDbCount: allWhitelistDb.length,
      unauthorizedCount: unauthorizedOrigins.length,
      totalBypassAlerts: telemetryState.bypassAlerts.length,
      enforceWhitelist,
      allowDirectAccess
    },
    origins,
    whitelistedList: allWhitelistDb,
    whitelistedOrigins,
    unauthorizedOrigins,
    intents,
    recentRequests: filteredRequests,
    bypassAlerts: telemetryState.bypassAlerts.slice(0, 60),
    customMessages: Array.from(customMessagesMap.values()),
    globalCustomMessage
  });
});

// 4. Custom Countermeasure Messages Endpoints
router.get('/api/master/custom-messages', requireMasterAuth, (req, res) => {
  res.json({
    success: true,
    customMessages: Array.from(customMessagesMap.values()),
    globalCustomMessage
  });
});

router.post('/api/master/custom-messages', requireMasterAuth, async (req, res) => {
  const { domain, heading, message, active, isGlobal } = req.body;

  if (isGlobal || domain === '*' || !domain) {
    globalCustomMessage = {
      heading: heading || 'Protected CSTV Broadcast Notice',
      message: message || '',
      active: active !== undefined ? Boolean(active) : true,
      updatedAt: new Date().toISOString()
    };
    await syncToRedis();
    return res.json({ success: true, globalCustomMessage });
  }

  const clean = domain.toLowerCase().trim().replace(/^https?:\/\//, '').replace(/^direct:\s*/i, '').split('/')[0].split(':')[0];
  const entry = {
    domain: clean,
    heading: heading || 'Unauthorized Broadcast Warning',
    message: message || '',
    active: active !== undefined ? Boolean(active) : true,
    updatedAt: new Date().toISOString()
  };

  customMessagesMap.set(clean, entry);
  if (domain && domain.toLowerCase() !== clean) {
    customMessagesMap.set(domain.toLowerCase(), entry);
  }
  await syncToRedis();
  res.json({ success: true, customMessage: entry });
});

router.delete('/api/master/custom-messages/:domain', requireMasterAuth, async (req, res) => {
  const clean = req.params.domain.toLowerCase().trim().replace(/^direct:\s*/i, '');
  const deleted = customMessagesMap.delete(clean);
  customMessagesMap.delete(req.params.domain.toLowerCase().trim());
  await syncToRedis();
  res.json({ success: true, deleted });
});

// Delete Origin / Caller completely from Telemetry & Tracking
router.delete('/api/master/origins/:originKey', requireMasterAuth, async (req, res) => {
  let originKey = decodeURIComponent(req.params.originKey).trim();
  let cleanDomain = originKey.replace(/^direct:\s*/i, '').trim();

  telemetryState.originStatsMap.delete(originKey);
  telemetryState.originStatsMap.delete(cleanDomain);
  telemetryState.originStatsMap.delete(`direct_${cleanDomain}`);

  whitelistMap.delete(cleanDomain.toLowerCase());
  customMessagesMap.delete(cleanDomain.toLowerCase());
  customMessagesMap.delete(originKey.toLowerCase());
  await syncToRedis();

  telemetryState.requestsRingBuffer = telemetryState.requestsRingBuffer.filter(
    r => r.origin !== originKey && r.ip !== cleanDomain && r.origin !== cleanDomain
  );

  res.json({ success: true, message: `Origin ${originKey} deleted.` });
});

// 5. 1-Click Toggle Block/Unlock for Any Origin
router.post('/api/master/domains/:domain/toggle-block', requireMasterAuth, async (req, res) => {
  const clean = req.params.domain.toLowerCase().trim();
  let entry = whitelistMap.get(clean);

  if (!entry) {
    const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(clean) || clean.includes(':');
    entry = {
      domain: clean,
      entryType: isIp ? 'ip' : 'domain',
      casino: false,
      sports: false,
      status: 'blocked',
      note: 'Auto-blocked from status inspector',
      hitCount: 0,
      lastAccess: new Date().toISOString(),
      createdAt: new Date().toISOString()
    };
    whitelistMap.set(clean, entry);
  } else {
    entry.status = entry.status === 'blocked' ? 'active' : 'blocked';
    if (entry.status === 'active') {
      entry.casino = true;
      entry.sports = true;
    }
  }

  await syncToRedis();
  res.json({ success: true, domain: entry });
});

// 6. Reset Telemetry Counters
router.post('/api/master/clear-telemetry', requireMasterAuth, (req, res) => {
  telemetryState.requestsRingBuffer = [];
  telemetryState.bypassAlerts = [];
  telemetryState.totalRequests = 0;
  telemetryState.allowedRequests = 0;
  telemetryState.blockedRequests = 0;
  telemetryState.originStatsMap.clear();
  telemetryState.intentStatsMap.clear();
  res.json({ success: true });
});

// 7. Get Whitelisted Domains
router.get('/api/master/domains', requireMasterAuth, (req, res) => {
  const list = Array.from(whitelistMap.values()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ success: true, count: list.length, domains: list });
});

// 8. Add Whitelist Domain / IP
router.post('/api/master/domains', requireMasterAuth, async (req, res) => {
  let { domain, casino, sports, note, comment } = req.body;
  if (!domain) return res.status(400).json({ success: false, error: 'Domain or IP is required' });

  let clean = domain.trim().toLowerCase();
  clean = clean.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
  const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(clean) || clean.includes(':');

  const entry = {
    domain: clean,
    entryType: isIp ? 'ip' : 'domain',
    casino: casino !== undefined ? Boolean(casino) : true,
    sports: sports !== undefined ? Boolean(sports) : true,
    status: 'active',
    note: note || comment || '',
    hitCount: 0,
    lastAccess: null,
    createdAt: new Date().toISOString()
  };

  whitelistMap.set(clean, entry);
  await syncToRedis();
  res.json({ success: true, domain: entry });
});

router.post('/api/master/whitelist', requireMasterAuth, async (req, res) => {
  let { domain, casino, sports, note, comment } = req.body;
  if (!domain) return res.status(400).json({ success: false, error: 'Domain or IP is required' });

  let clean = domain.trim().toLowerCase();
  clean = clean.replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
  const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(clean) || clean.includes(':');

  const entry = {
    domain: clean,
    entryType: isIp ? 'ip' : 'domain',
    casino: casino !== undefined ? Boolean(casino) : true,
    sports: sports !== undefined ? Boolean(sports) : true,
    status: 'active',
    note: note || comment || 'Quick Whitelisted',
    hitCount: 0,
    lastAccess: null,
    createdAt: new Date().toISOString()
  };

  whitelistMap.set(clean, entry);
  await syncToRedis();
  res.json({ success: true, domain: entry });
});

// 9. Update / Toggle Domain Permissions
router.patch('/api/master/domains/:domain', requireMasterAuth, async (req, res) => {
  const clean = req.params.domain.toLowerCase().trim();
  const entry = whitelistMap.get(clean);
  if (!entry) return res.status(404).json({ success: false, error: 'Domain not found' });

  if (req.body.casino !== undefined) entry.casino = Boolean(req.body.casino);
  if (req.body.sports !== undefined) entry.sports = Boolean(req.body.sports);
  if (req.body.status !== undefined) entry.status = req.body.status === 'blocked' ? 'blocked' : 'active';
  if (req.body.note !== undefined) entry.note = req.body.note;

  await syncToRedis();
  res.json({ success: true, domain: entry });
});

// 10. Delete Whitelist Domain
router.delete('/api/master/domains/:domain', requireMasterAuth, async (req, res) => {
  const clean = req.params.domain.toLowerCase().trim();
  const deleted = whitelistMap.delete(clean);
  await syncToRedis();
  res.json({ success: true, deleted });
});

// 11. Get Recent Security & Audit Logs
router.get('/api/master/logs', requireMasterAuth, (req, res) => {
  res.json({ success: true, count: auditLogs.length, logs: auditLogs });
});

// 12. Toggle Settings (Strict Enforce / Direct Access)
router.post('/api/master/settings', requireMasterAuth, async (req, res) => {
  if (req.body.enforceWhitelist !== undefined) enforceWhitelist = Boolean(req.body.enforceWhitelist);
  if (req.body.allowDirectAccess !== undefined) allowDirectAccess = Boolean(req.body.allowDirectAccess);
  await syncToRedis();
  res.json({ success: true, enforceWhitelist, allowDirectAccess });
});

// 12B. Become a Partner (Full Stream Provider Access for Partner Server IPs)
router.get('/api/master/partners', requireMasterAuth, (req, res) => {
  const list = Array.from(partnersMap.values()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json({ success: true, count: list.length, partners: list });
});

router.post('/api/master/partners', requireMasterAuth, async (req, res) => {
  const { ip, name, note } = req.body || {};
  if (!ip) return res.status(400).json({ success: false, error: 'Partner Server IP is required' });
  const cleanIp = String(ip).trim().replace(/^::ffff:/, '');
  const existing = partnersMap.get(cleanIp);
  const entry = {
    ip: cleanIp,
    name: (name || existing?.name || `Partner-${cleanIp}`).trim(),
    note: (note || existing?.note || 'Full CSTV Stream Provider Access').trim(),
    casino: true,
    sports: true,
    fullAccess: true,
    status: 'active',
    hitCount: existing?.hitCount || 0,
    lastAccess: existing?.lastAccess || null,
    createdAt: existing?.createdAt || new Date().toISOString()
  };
  partnersMap.set(cleanIp, entry);
  await syncToRedis();
  res.json({ success: true, partner: entry });
});

router.post('/api/master/partners/:ip/toggle', requireMasterAuth, async (req, res) => {
  const cleanIp = String(req.params.ip || '').trim().replace(/^::ffff:/, '');
  const entry = partnersMap.get(cleanIp);
  if (!entry) return res.status(404).json({ success: false, error: 'Partner IP not found' });
  entry.status = entry.status === 'active' ? 'blocked' : 'active';
  await syncToRedis();
  res.json({ success: true, partner: entry });
});

router.delete('/api/master/partners/:ip', requireMasterAuth, async (req, res) => {
  const cleanIp = String(req.params.ip || '').trim().replace(/^::ffff:/, '');
  const deleted = partnersMap.delete(cleanIp);
  await syncToRedis();
  res.json({ success: true, deleted });
});

// 13. Route Handlers for /status and /master/status
router.get(['/status', '/master/status'], (req, res) => {
  const distHtml = path.join(__dirname, '../frontend/dist/index.html');
  if (fs.existsSync(distHtml)) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return res.sendFile(distHtml);
  }
  return res.redirect('/master#status');
});

// -------------------------------------------------------------
// SERVE THE MASTER ADMIN DASHBOARD UI (/master)
// -------------------------------------------------------------
router.get('/master', (req, res) => {
  const distHtml = path.join(__dirname, '../frontend/dist/index.html');
  if (fs.existsSync(distHtml)) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    return res.sendFile(distHtml);
  }

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CSTV Master Guard | Domain Access Control</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <style>
    @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600&display=swap');
    body { font-family: 'Plus Jakarta Sans', sans-serif; background-color: #07090e; }
    .font-mono { font-family: 'JetBrains Mono', monospace; }
    .glass-card { background: rgba(15, 23, 42, 0.75); backdrop-filter: blur(12px); border: 1px solid rgba(255, 255, 255, 0.08); }
    .custom-scroll::-webkit-scrollbar { width: 6px; height: 6px; }
    .custom-scroll::-webkit-scrollbar-thumb { background: #334155; border-radius: 4px; }
    .custom-scroll::-webkit-scrollbar-track { background: #0f172a; }
  </style>
</head>
<body class="text-slate-200 min-h-screen flex flex-col antialiased">

  <!-- LOGIN MODAL (Visible if not authenticated) -->
  <div id="loginView" class="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-4 backdrop-blur-md">
    <div class="glass-card w-full max-w-md p-8 rounded-2xl shadow-2xl relative border border-slate-800">
      <div class="flex items-center justify-center gap-3 mb-6">
        <div class="w-12 h-12 rounded-xl bg-gradient-to-tr from-rose-600 to-indigo-600 flex items-center justify-center shadow-lg shadow-rose-600/30">
          <svg class="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/></svg>
        </div>
        <div>
          <h1 class="text-xl font-bold text-white tracking-tight">CSTV Master Guard</h1>
          <p class="text-xs text-slate-400">Stream Security & Whitelist Center</p>
        </div>
      </div>

      <div id="loginError" class="hidden mb-4 p-3 bg-rose-500/10 border border-rose-500/30 rounded-lg text-rose-400 text-xs text-center font-medium"></div>

      <form id="loginForm" class="space-y-4">
        <div>
          <label class="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">Master ID</label>
          <input type="text" id="adminId" required placeholder="Enter ID" class="w-full bg-slate-900/90 border border-slate-700/80 rounded-xl px-4 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-rose-500 focus:ring-1 focus:ring-rose-500 transition">
        </div>
        <div>
          <label class="block text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1.5">Password</label>
          <input type="password" id="adminPass" required placeholder="••••••••" class="w-full bg-slate-900/90 border border-slate-700/80 rounded-xl px-4 py-2.5 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-rose-500 focus:ring-1 focus:ring-rose-500 transition">
        </div>
        <button type="submit" class="w-full bg-gradient-to-r from-rose-600 to-indigo-600 hover:from-rose-500 hover:to-indigo-500 text-white font-semibold py-2.5 rounded-xl shadow-lg shadow-rose-600/25 transition-all text-sm mt-2 flex items-center justify-center gap-2">
          <span>Authenticate Session</span>
          <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M14 5l7 7m0 0l-7 7m7-7H3"/></svg>
        </button>
      </form>
    </div>
  </div>

  <!-- DASHBOARD WRAPPER -->
  <div id="dashboardView" class="hidden flex-1 flex flex-col">
    <!-- Navbar -->
    <header class="border-b border-slate-800/80 bg-slate-950/60 sticky top-0 z-40 backdrop-blur-md">
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
        <div class="flex items-center gap-3">
          <div class="w-9 h-9 rounded-lg bg-rose-600 flex items-center justify-center shadow-md shadow-rose-600/30">
            <svg class="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"/></svg>
          </div>
          <div>
            <div class="flex items-center gap-2">
              <span class="text-base font-bold text-white tracking-tight">CSTV Master Guard</span>
              <span class="px-2 py-0.5 text-[10px] font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 rounded-full flex items-center gap-1">
                <span class="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse"></span>
                ACTIVE
              </span>
            </div>
            <p class="text-[11px] text-slate-400">Strict Domain Whitelist & Anti-Theft Protection</p>
          </div>
        </div>

        <div class="flex items-center gap-3">
          <button id="refreshBtn" class="p-2 text-slate-400 hover:text-white bg-slate-900 border border-slate-800 rounded-lg hover:bg-slate-800 transition text-xs flex items-center gap-1.5 px-3">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>
            <span>Refresh</span>
          </button>
          <button id="logoutBtn" class="p-2 text-rose-400 hover:text-white bg-rose-500/10 hover:bg-rose-500 border border-rose-500/30 rounded-lg transition text-xs flex items-center gap-1.5 px-3">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"/></svg>
            <span>Exit</span>
          </button>
        </div>
      </div>
    </header>

    <!-- Content Area -->
    <main class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 flex-1 space-y-6 w-full">

      <!-- Metrics Row -->
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div class="glass-card p-4 rounded-xl border border-slate-800/80">
          <div class="flex items-center justify-between text-slate-400 mb-1">
            <span class="text-xs font-medium">Whitelisted Domains</span>
            <svg class="w-4 h-4 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9"/></svg>
          </div>
          <div id="statTotalDomains" class="text-2xl font-bold text-white font-mono">0</div>
        </div>

        <div class="glass-card p-4 rounded-xl border border-slate-800/80">
          <div class="flex items-center justify-between text-slate-400 mb-1">
            <span class="text-xs font-medium">Casino TV Allowed</span>
            <span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/30">CASINO</span>
          </div>
          <div id="statCasinoCount" class="text-2xl font-bold text-amber-300 font-mono">0</div>
        </div>

        <div class="glass-card p-4 rounded-xl border border-slate-800/80">
          <div class="flex items-center justify-between text-slate-400 mb-1">
            <span class="text-xs font-medium">Sports TV Allowed</span>
            <span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-400 border border-sky-500/30">SPORTS</span>
          </div>
          <div id="statSportsCount" class="text-2xl font-bold text-sky-300 font-mono">0</div>
        </div>

        <div class="glass-card p-4 rounded-xl border border-slate-800/80">
          <div class="flex items-center justify-between text-slate-400 mb-1">
            <span class="text-xs font-medium">Blocked Attacks Caught</span>
            <svg class="w-4 h-4 text-rose-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636"/></svg>
          </div>
          <div id="statBlockedHits" class="text-2xl font-bold text-rose-400 font-mono">0</div>
        </div>
      </div>

      <!-- Live Stream Brain & Multi-Provider Failover Card -->
      <div class="glass-card p-5 rounded-xl border border-slate-800">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between pb-4 border-b border-slate-800 gap-3">
          <div class="flex items-center gap-3">
            <span class="relative flex h-3 w-3">
              <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
              <span class="relative inline-flex rounded-full h-3 w-3 bg-emerald-500"></span>
            </span>
            <div>
              <h2 class="text-sm font-bold text-white tracking-wide uppercase">Multi-Provider Live Stream Brain</h2>
              <p class="text-xs text-slate-400">Sticky Zero-Latency Routing & Autonomous 0.1s Failover Protection</p>
            </div>
          </div>
          <div class="flex items-center gap-2">
            <span class="text-xs text-slate-400">Active Primary:</span>
            <span id="activeProviderBadge" class="px-3 py-1 text-xs font-bold rounded-lg bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">CBTFexchange (8292463648)</span>
          </div>
        </div>

        <div id="providerPoolGrid" class="grid grid-cols-1 sm:grid-cols-4 gap-3 mt-4">
          <!-- Dynamic Provider Cards rendered by JS -->
        </div>

        <div id="failoverAlertBanner" class="hidden mt-4 p-3 bg-rose-500/10 border border-rose-500/30 rounded-lg text-rose-300 text-xs flex items-center gap-2">
          <svg class="w-4 h-4 text-rose-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>
          <span id="failoverAlertText"></span>
        </div>
      </div>

      <!-- Action & Filter Bar -->
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 glass-card p-4 rounded-xl border border-slate-800">
        <div class="flex items-center gap-3">
          <button id="openAddModalBtn" class="bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-semibold text-xs py-2.5 px-4 rounded-lg shadow-md shadow-emerald-600/20 flex items-center gap-2 transition">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg>
            <span>+ Add Authorized Domain / IP</span>
          </button>

          <div class="flex items-center gap-2 bg-slate-900 border border-slate-800 px-3 py-1.5 rounded-lg">
            <span class="text-xs text-slate-400">Strict Enforcement:</span>
            <button id="toggleEnforceBtn" class="text-xs font-semibold px-2 py-0.5 rounded transition bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">ON</button>
          </div>

          <div class="flex items-center gap-2 bg-slate-900 border border-slate-800 px-3 py-1.5 rounded-lg">
            <span class="text-xs text-slate-400">Direct Browser Test:</span>
            <button id="toggleDirectBtn" class="text-xs font-semibold px-2 py-0.5 rounded transition bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">ON</button>
          </div>
        </div>

        <div class="relative">
          <input type="text" id="domainSearch" placeholder="Filter domains..." class="w-full sm:w-64 bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500">
        </div>
      </div>

      <!-- Whitelisted Domains Table -->
      <div class="glass-card rounded-xl border border-slate-800 overflow-hidden">
        <div class="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between">
          <div class="flex items-center gap-2">
            <h2 class="text-sm font-bold text-white uppercase tracking-wider">Authorized Whitelist Registry</h2>
            <span id="domainCountBadge" class="text-xs px-2 py-0.5 rounded-full bg-slate-800 text-slate-400 font-mono">0</span>
          </div>
          <span class="text-xs text-slate-400">Only authorized domains can embed streams</span>
        </div>

        <div class="overflow-x-auto custom-scroll">
          <table class="w-full text-left text-xs">
            <thead class="bg-slate-950/80 text-slate-400 uppercase tracking-wider font-semibold border-b border-slate-800">
              <tr>
                <th class="py-3 px-5">Domain / Hostname</th>
                <th class="py-3 px-4 text-center">Casino TV</th>
                <th class="py-3 px-4 text-center">Sports TV</th>
                <th class="py-3 px-4 text-center">Status</th>
                <th class="py-3 px-4 text-center">Total Requests</th>
                <th class="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody id="domainsTableBody" class="divide-y divide-slate-800/60">
              <tr>
                <td colspan="6" class="py-8 text-center text-slate-500">Loading whitelist registry...</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Real-Time Access & Blocked Attempts Log -->
      <div class="glass-card rounded-xl border border-slate-800 overflow-hidden">
        <div class="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between">
          <div class="flex items-center gap-2">
            <h2 class="text-sm font-bold text-white uppercase tracking-wider">Live Security Access Logs</h2>
            <span class="w-2 h-2 rounded-full bg-emerald-400 animate-ping"></span>
          </div>
          <span class="text-xs text-slate-400">Real-time attempt interception</span>
        </div>

        <div class="overflow-x-auto custom-scroll max-h-80">
          <table class="w-full text-left text-xs">
            <thead class="bg-slate-950/80 text-slate-400 uppercase tracking-wider font-semibold border-b border-slate-800 sticky top-0">
              <tr>
                <th class="py-2.5 px-5">Timestamp</th>
                <th class="py-2.5 px-4">Feed Type</th>
                <th class="py-2.5 px-4">Origin Domain / Referer</th>
                <th class="py-2.5 px-4">Client IP</th>
                <th class="py-2.5 px-4 text-center">Verdict</th>
                <th class="py-2.5 px-5">Security Note</th>
              </tr>
            </thead>
            <tbody id="logsTableBody" class="divide-y divide-slate-800/60 font-mono">
              <tr>
                <td colspan="6" class="py-8 text-center text-slate-500 font-sans">Listening for real-time stream requests...</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

    </main>
  </div>

  <!-- ADD DOMAIN MODAL -->
  <div id="addModal" class="hidden fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm">
    <div class="glass-card w-full max-w-md p-6 rounded-2xl border border-slate-700 shadow-2xl relative">
      <div class="flex items-center justify-between mb-4 border-b border-slate-800 pb-3">
        <h3 class="text-base font-bold text-white flex items-center gap-2">
          <svg class="w-4 h-4 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/></svg>
          <span>Whitelist New Domain / Partner</span>
        </h3>
        <button id="closeAddModalBtn" class="text-slate-400 hover:text-white text-lg">&times;</button>
      </div>

      <form id="addDomainForm" class="space-y-4">
        <div>
          <label class="block text-xs font-semibold text-slate-300 mb-1">Domain or Subdomain</label>
          <input type="text" id="newDomainInput" required placeholder="e.g. aura.igambli.com or *.igambli.com" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-3.5 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500">
          <p class="text-[11px] text-slate-500 mt-1">Wildcard format supported (*.domain.com)</p>
        </div>

        <div>
          <label class="block text-xs font-semibold text-slate-300 mb-1">Partner Note / Label</label>
          <input type="text" id="newDomainNote" placeholder="e.g. Client Aura Production" class="w-full bg-slate-900 border border-slate-700 rounded-lg px-3.5 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-emerald-500">
        </div>

        <div class="pt-2">
          <label class="block text-xs font-semibold text-slate-300 mb-2">Stream Feed Authorization</label>
          <div class="grid grid-cols-2 gap-3">
            <label class="flex items-center gap-2 p-3 bg-slate-900/80 border border-slate-800 rounded-lg cursor-pointer hover:border-amber-500/50 transition">
              <input type="checkbox" id="allowCasinoCheckbox" checked class="w-4 h-4 rounded text-amber-500 focus:ring-amber-500 bg-slate-800 border-slate-700">
              <div>
                <span class="text-xs font-bold text-amber-400 block">Casino TV</span>
                <span class="text-[10px] text-slate-400">All 17 live tables</span>
              </div>
            </label>

            <label class="flex items-center gap-2 p-3 bg-slate-900/80 border border-slate-800 rounded-lg cursor-pointer hover:border-sky-500/50 transition">
              <input type="checkbox" id="allowSportsCheckbox" checked class="w-4 h-4 rounded text-sky-500 focus:ring-sky-500 bg-slate-800 border-slate-700">
              <div>
                <span class="text-xs font-bold text-sky-400 block">Sports TV</span>
                <span class="text-[10px] text-slate-400">Cricket, Soccer, etc.</span>
              </div>
            </label>
          </div>
        </div>

        <div class="flex items-center justify-end gap-2 pt-3 border-t border-slate-800 mt-4">
          <button type="button" id="cancelAddBtn" class="px-4 py-2 text-xs text-slate-400 hover:text-white bg-slate-900 rounded-lg border border-slate-800 transition">Cancel</button>
          <button type="submit" class="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg shadow-md shadow-emerald-600/30 transition flex items-center gap-1.5">
            <span>Authorize & Save</span>
          </button>
        </div>
      </form>
    </div>
  </div>

  <!-- SCRIPT LOGIC -->
  <script>
    let masterToken = localStorage.getItem('cstv_master_token') || '';
    let domainsCache = [];

    // Elements
    const loginView = document.getElementById('loginView');
    const dashboardView = document.getElementById('dashboardView');
    const loginForm = document.getElementById('loginForm');
    const loginError = document.getElementById('loginError');
    const logoutBtn = document.getElementById('logoutBtn');
    const refreshBtn = document.getElementById('refreshBtn');
    const addModal = document.getElementById('addModal');
    const openAddModalBtn = document.getElementById('openAddModalBtn');
    const closeAddModalBtn = document.getElementById('closeAddModalBtn');
    const cancelAddBtn = document.getElementById('cancelAddBtn');
    const addDomainForm = document.getElementById('addDomainForm');
    const toggleEnforceBtn = document.getElementById('toggleEnforceBtn');
    const toggleDirectBtn = document.getElementById('toggleDirectBtn');

    // Init Session
    if (masterToken) {
      loadDashboard();
    } else {
      loginView.classList.remove('hidden');
    }

    // Login Form Submit
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      loginError.classList.add('hidden');
      const id = document.getElementById('adminId').value;
      const pass = document.getElementById('adminPass').value;

      try {
        const res = await fetch('/api/master/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, pass })
        });
        const d = await res.json();
        if (d.success && d.token) {
          masterToken = d.token;
          localStorage.setItem('cstv_master_token', masterToken);
          loadDashboard();
        } else {
          loginError.textContent = d.error || 'Authentication failed';
          loginError.classList.remove('hidden');
        }
      } catch (err) {
        loginError.textContent = 'Network or server error';
        loginError.classList.remove('hidden');
      }
    });

    // Logout
    logoutBtn.addEventListener('click', () => {
      masterToken = '';
      localStorage.removeItem('cstv_master_token');
      dashboardView.classList.add('hidden');
      loginView.classList.remove('hidden');
    });

    // Refresh
    refreshBtn.addEventListener('click', () => {
      loadDashboard();
    });

    // Load Dashboard Data
    async function loadDashboard() {
      try {
        const headers = { 'Authorization': 'Bearer ' + masterToken };
        
        // Status & Stats
        const statusRes = await fetch('/api/master/status', { headers });
        if (statusRes.status === 401) {
          localStorage.removeItem('cstv_master_token');
          loginView.classList.remove('hidden');
          dashboardView.classList.add('hidden');
          return;
        }
        const statusData = await statusRes.json();

        loginView.classList.add('hidden');
        dashboardView.classList.remove('hidden');

        if (statusData.success) {
          const s = statusData.stats;
          document.getElementById('statTotalDomains').textContent = s.total;
          document.getElementById('statCasinoCount').textContent = s.casinoCount;
          document.getElementById('statSportsCount').textContent = s.sportsCount;
          document.getElementById('statBlockedHits').textContent = s.blockedAttempts;

          toggleEnforceBtn.textContent = s.enforceWhitelist ? 'ON' : 'OFF';
          toggleEnforceBtn.className = s.enforceWhitelist 
            ? 'text-xs font-semibold px-2 py-0.5 rounded transition bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
            : 'text-xs font-semibold px-2 py-0.5 rounded transition bg-rose-500/20 text-rose-400 border border-rose-500/30';

          toggleDirectBtn.textContent = s.allowDirectAccess ? 'ON' : 'OFF';
          toggleDirectBtn.className = s.allowDirectAccess 
            ? 'text-xs font-semibold px-2 py-0.5 rounded transition bg-emerald-500/20 text-emerald-400 border border-emerald-500/30'
            : 'text-xs font-semibold px-2 py-0.5 rounded transition bg-rose-500/20 text-rose-400 border border-rose-500/30';

          if (statusData.failover) {
            const fo = statusData.failover;
            const badge = document.getElementById('activeProviderBadge');
            if (badge) {
              const activeAccount = fo.providers?.find(p => p.key === fo.activeProvider)?.accounts?.[0];
              badge.textContent = fo.activeProviderName + (activeAccount ? ' (' + activeAccount + ')' : '');
            }
            const grid = document.getElementById('providerPoolGrid');
            if (grid && Array.isArray(fo.providers)) {
              grid.innerHTML = fo.providers.map(p => {
                const isActive = p.isActive;
                const isError = p.status === 'ERROR' || p.failureCount > 0;
                const statusColor = isActive ? 'border-emerald-500/50 bg-emerald-950/20 text-emerald-400' : (isError ? 'border-rose-500/40 bg-rose-950/20 text-rose-400' : 'border-slate-800 bg-slate-900/50 text-slate-300');
                const badgeColor = isActive ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' : (isError ? 'bg-rose-500/20 text-rose-300 border-rose-500/40' : 'bg-slate-800 text-slate-400 border-slate-700');
                return '<div class="p-3 rounded-xl border ' + statusColor + ' flex flex-col justify-between space-y-2">' +
                  '<div class="flex items-center justify-between">' +
                    '<span class="font-bold text-xs text-white">' + p.name + '</span>' +
                    '<span class="text-[10px] font-semibold px-2 py-0.5 rounded border ' + badgeColor + '">' + p.status + '</span>' +
                  '</div>' +
                  '<div class="text-[11px] text-slate-400 space-y-0.5">' +
                    '<div>Accounts: ' + (p.accounts.join(', ') || 'N/A') + '</div>' +
                    (p.lastError ? '<div class="text-rose-400 text-[10px] truncate" title="' + p.lastError + '">Err: ' + p.lastError + '</div>' : '') +
                  '</div>' +
                '</div>';
              }).join('');
            }
            const alertBanner = document.getElementById('failoverAlertBanner');
            const alertText = document.getElementById('failoverAlertText');
            if (alertBanner && alertText) {
              if (fo.lastFailover) {
                alertBanner.classList.remove('hidden');
                alertText.textContent = 'Auto-Failover Event: Switched ' + fo.lastFailover.from + ' -> ' + fo.lastFailover.to + ' (' + fo.lastFailover.reason + ') at ' + new Date(fo.lastFailover.at).toLocaleTimeString();
              } else {
                alertBanner.classList.add('hidden');
              }
            }
          }
        }

        // Domains
        const domainsRes = await fetch('/api/master/domains', { headers });
        const domainsData = await domainsRes.json();
        if (domainsData.success) {
          domainsCache = domainsData.domains;
          renderDomainsTable(domainsCache);
        }

        // Logs
        const logsRes = await fetch('/api/master/logs', { headers });
        const logsData = await logsRes.json();
        if (logsData.success) {
          renderLogsTable(logsData.logs);
        }

      } catch (err) {
        console.error('Error loading dashboard:', err);
      }
    }

    // Render Domains Table
    function renderDomainsTable(list) {
      const tbody = document.getElementById('domainsTableBody');
      document.getElementById('domainCountBadge').textContent = list.length;

      if (!list || list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="py-8 text-center text-slate-500">No whitelisted domains configured yet.</td></tr>';
        return;
      }

      tbody.innerHTML = list.map(item => {
        const isBlocked = item.status === 'blocked';
        return \`
          <tr class="hover:bg-slate-900/60 transition">
            <td class="py-3.5 px-5">
              <div class="flex items-center gap-2.5">
                <div class="w-7 h-7 rounded-lg bg-slate-800 flex items-center justify-center text-slate-400">
                  <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9"/></svg>
                </div>
                <div>
                  <div class="font-mono text-white text-xs font-semibold">\${item.domain}</div>
                  <div class="text-[11px] text-slate-400">\${item.note || 'Partner client'}</div>
                </div>
              </div>
            </td>

            <td class="py-3.5 px-4 text-center">
              <button onclick="togglePermission('\${item.domain}', 'casino', \${!item.casino})" class="px-2.5 py-1 rounded text-[10px] font-bold uppercase transition \${item.casino ? 'bg-amber-500/15 text-amber-300 border border-amber-500/40 hover:bg-amber-500/25' : 'bg-slate-800 text-slate-500 hover:text-slate-300'}">
                \${item.casino ? '✓ Authorized' : '✕ Disabled'}
              </button>
            </td>

            <td class="py-3.5 px-4 text-center">
              <button onclick="togglePermission('\${item.domain}', 'sports', \${!item.sports})" class="px-2.5 py-1 rounded text-[10px] font-bold uppercase transition \${item.sports ? 'bg-sky-500/15 text-sky-300 border border-sky-500/40 hover:bg-sky-500/25' : 'bg-slate-800 text-slate-500 hover:text-slate-300'}">
                \${item.sports ? '✓ Authorized' : '✕ Disabled'}
              </button>
            </td>

            <td class="py-3.5 px-4 text-center">
              <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-bold uppercase \${isBlocked ? 'bg-rose-500/10 text-rose-400 border border-rose-500/30' : 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30'}">
                <span class="w-1.5 h-1.5 rounded-full \${isBlocked ? 'bg-rose-400' : 'bg-emerald-400'}"></span>
                \${isBlocked ? 'BLOCKED' : 'ACTIVE'}
              </span>
            </td>

            <td class="py-3.5 px-4 text-center font-mono text-slate-300">
              \${item.hitCount || 0}
            </td>

            <td class="py-3.5 px-5 text-right">
              <div class="flex items-center justify-end gap-2">
                <button onclick="toggleStatus('\${item.domain}', '\${isBlocked ? 'active' : 'blocked'}')" class="p-1.5 text-xs rounded hover:bg-slate-800 transition \${isBlocked ? 'text-emerald-400 hover:text-emerald-300' : 'text-amber-400 hover:text-amber-300'}" title="\${isBlocked ? 'Unblock domain' : 'Block domain'}">
                  \${isBlocked ? 'Unblock' : 'Block'}
                </button>
                <button onclick="deleteDomain('\${item.domain}')" class="p-1.5 text-slate-500 hover:text-rose-400 hover:bg-rose-500/10 rounded transition" title="Delete from whitelist">
                  <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                </button>
              </div>
            </td>
          </tr>
        \`;
      }).join('');
    }

    // Render Logs Table
    function renderLogsTable(logs) {
      const tbody = document.getElementById('logsTableBody');
      if (!logs || logs.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="py-8 text-center text-slate-500 font-sans">No recent access events recorded.</td></tr>';
        return;
      }

      tbody.innerHTML = logs.slice(0, 100).map(l => {
        const isAllowed = l.action === 'ALLOWED';
        const dateStr = new Date(l.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        return \`
          <tr class="hover:bg-slate-900/60 transition">
            <td class="py-2.5 px-5 text-slate-400 text-[11px] whitespace-nowrap">\${dateStr}</td>
            <td class="py-2.5 px-4 font-sans">
              <span class="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase \${l.type === 'casino' ? 'bg-amber-500/15 text-amber-300' : 'bg-sky-500/15 text-sky-300'}">\${l.type}</span>
            </td>
            <td class="py-2.5 px-4 text-white font-medium text-xs">\${l.domain}</td>
            <td class="py-2.5 px-4 text-slate-400 text-[11px]">\${l.ip}</td>
            <td class="py-2.5 px-4 text-center">
              <span class="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase \${isAllowed ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30' : 'bg-rose-500/15 text-rose-400 border border-rose-500/30'}">
                \${l.action}
              </span>
            </td>
            <td class="py-2.5 px-5 text-slate-400 text-[11px] font-sans">
              \${l.reason}
              \${!isAllowed && l.domain !== 'Direct Access' && l.domain !== 'Direct / No-Referer' ? \`<button onclick="quickWhitelist('\${l.domain}')" class="ml-2 text-emerald-400 hover:underline text-[10px]">+ Whitelist</button>\` : ''}
            </td>
          </tr>
        \`;
      }).join('');
    }

    // Modal Handlers
    openAddModalBtn.onclick = () => addModal.classList.remove('hidden');
    closeAddModalBtn.onclick = () => addModal.classList.add('hidden');
    cancelAddBtn.onclick = () => addModal.classList.add('hidden');

    // Add Domain Form
    addDomainForm.onsubmit = async (e) => {
      e.preventDefault();
      const domain = document.getElementById('newDomainInput').value;
      const note = document.getElementById('newDomainNote').value;
      const casino = document.getElementById('allowCasinoCheckbox').checked;
      const sports = document.getElementById('allowSportsCheckbox').checked;

      const res = await fetch('/api/master/domains', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + masterToken },
        body: JSON.stringify({ domain, note, casino, sports })
      });
      const d = await res.json();
      if (d.success) {
        addModal.classList.add('hidden');
        addDomainForm.reset();
        loadDashboard();
      } else {
        alert(d.error || 'Failed to add domain');
      }
    };

    // Toggle Permission
    window.togglePermission = async function(domain, type, val) {
      await fetch('/api/master/domains/' + encodeURIComponent(domain), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + masterToken },
        body: JSON.stringify({ [type]: val })
      });
      loadDashboard();
    };

    // Toggle Status (Block / Unblock)
    window.toggleStatus = async function(domain, status) {
      await fetch('/api/master/domains/' + encodeURIComponent(domain), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + masterToken },
        body: JSON.stringify({ status })
      });
      loadDashboard();
    };

    // Delete Domain
    window.deleteDomain = async function(domain) {
      if (!confirm('Remove "' + domain + '" from whitelist registry?')) return;
      await fetch('/api/master/domains/' + encodeURIComponent(domain), {
        method: 'DELETE',
        headers: { 'Authorization': 'Bearer ' + masterToken }
      });
      loadDashboard();
    };

    // Quick Whitelist from Logs
    window.quickWhitelist = function(domain) {
      document.getElementById('newDomainInput').value = domain;
      document.getElementById('newDomainNote').value = 'Quick added from security log';
      addModal.classList.remove('hidden');
    };

    // Toggle Enforce
    toggleEnforceBtn.onclick = async () => {
      const current = toggleEnforceBtn.textContent.trim() === 'ON';
      await fetch('/api/master/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + masterToken },
        body: JSON.stringify({ enforceWhitelist: !current })
      });
      loadDashboard();
    };

    // Toggle Direct Access
    toggleDirectBtn.onclick = async () => {
      const current = toggleDirectBtn.textContent.trim() === 'ON';
      await fetch('/api/master/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + masterToken },
        body: JSON.stringify({ allowDirectAccess: !current })
      });
      loadDashboard();
    };

    // Search filter
    document.getElementById('domainSearch').addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase().trim();
      const filtered = domainsCache.filter(item => item.domain.toLowerCase().includes(q) || (item.note && item.note.toLowerCase().includes(q)));
      renderDomainsTable(filtered);
    });

    // Auto-refresh every 10 seconds
    setInterval(() => {
      if (masterToken && !dashboardView.classList.contains('hidden')) {
        loadDashboard();
      }
    }, 10000);
  </script>
</body>
</html>`);
});

// Initialize on boot
initWhitelist();

module.exports = {
  router,
  verifyAccess,
  renderUnauthorizedScreen,
  initWhitelist,
  findMatchedEntry,
  getFrameAncestorsCSP,
  getAllowedDomainsList,
  verifyWebSocketAccess,
  isEnforceWhitelist,
  extractDomain,
  trafficMiddleware,
  recordRequestTelemetry,
  getCustomMessageForDomain,
  telemetryState
};
