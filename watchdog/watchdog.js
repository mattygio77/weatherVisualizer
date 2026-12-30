#!/usr/bin/env node
/**
 * Weather Station Discord Watchdog
 *
 * Monitors the AcuRite weather stack 100% from memory / Docker socket (zero HDD writes):
 *   1. pi-relay health & forward errors (GET http://pi-relay:3001/health)
 *   2. Sensor telemetry freshness (alerts if no reading > STALE_MINUTES)
 *   3. Sensor low battery (battery_ok === 0)
 *   4. weather-web HTTP reachability (GET http://weather-web:3000/)
 *   5. Container health & rtl_433 restart flapping (read-only via /var/run/docker.sock)
 *
 * Sends Discord embeds on alert, periodic reminder, and recovery.
 * Webhook URL is read from DISCORD_WEBHOOK_URL env var or WEBHOOK_FILE (default: /config/discord_webhook.txt).
 *
 * Run `node watchdog.js --test` to send a test notification immediately.
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const PI_RELAY_HEALTH_URL = process.env.PI_RELAY_HEALTH_URL || 'http://pi-relay:3001/health';
const WEATHER_WEB_URL = process.env.WEATHER_WEB_URL || 'http://weather-web:3000/';
const DOCKER_SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock';
const WEBHOOK_FILE = process.env.WEBHOOK_FILE || '/config/discord_webhook.txt';
const WATCHED_CONTAINERS = (process.env.WATCHED_CONTAINERS || 'weather-web,pi-relay,rtl_433')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const CHECK_INTERVAL_SEC = parseInt(process.env.CHECK_INTERVAL_SEC || '60', 10);
const STALE_MINUTES = parseFloat(process.env.STALE_MINUTES || '10');
const FLAP_RESTARTS_THRESHOLD = parseInt(process.env.FLAP_RESTARTS_THRESHOLD || '3', 10);
const FLAP_WINDOW_MINUTES = parseFloat(process.env.FLAP_WINDOW_MINUTES || '10');
const REMINDER_HOURS = parseFloat(process.env.REMINDER_HOURS || '6');
const CONSECUTIVE_FAILS_TO_ALERT = parseInt(process.env.CONSECUTIVE_FAILS_TO_ALERT || '2', 10);
const STARTUP_GRACE_SEC = parseInt(process.env.STARTUP_GRACE_SEC || '90', 10);
const BATTERY_REMINDER_HOURS = 24;
const FORWARD_ERROR_WINDOW_MIN = 10;

const COLORS = {
  alert: 0xef4444,   // red
  warn: 0xf59e0b,    // amber
  recover: 0x22c55e, // green
  info: 0x3b82f6     // blue
};

const startedAtMs = Date.now();
const lastRestartCounts = new Map(); // container -> number
const restartEvents = new Map();     // container -> timestampMs[]
let lastForwardErrors = null;
let forwardErrorEvents = [];         // { ts, delta }[]

// key -> { active, failCount, lastSentMs, lastTitle, lastDetail, severity }
const alertState = new Map();

function getWebhookUrl() {
  const envUrl = (process.env.DISCORD_WEBHOOK_URL || '').trim();
  if (envUrl) return envUrl;
  try {
    if (fs.existsSync(WEBHOOK_FILE)) {
      const fileUrl = fs.readFileSync(WEBHOOK_FILE, 'utf-8').trim();
      if (fileUrl) return fileUrl;
    }
  } catch (err) {
    console.warn(`[watchdog] Could not read ${WEBHOOK_FILE}: ${err.message}`);
  }
  return '';
}

function sendDiscordEmbed({ title, description, color, fields = [] }) {
  const webhookUrl = getWebhookUrl();
  if (!webhookUrl) {
    console.warn(`[watchdog] [NO WEBHOOK] ${title}: ${description}`);
    return Promise.resolve(false);
  }

  const payload = JSON.stringify({
    username: 'Weather Station Watchdog',
    embeds: [
      {
        title,
        description,
        color,
        fields,
        timestamp: new Date().toISOString()
      }
    ]
  });

  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(webhookUrl);
    } catch (err) {
      console.error(`[watchdog] Invalid Discord webhook URL: ${err.message}`);
      return resolve(false);
    }

    const client = target.protocol === 'http:' ? http : https;
    const req = client.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'http:' ? 80 : 443),
        path: target.pathname + target.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 8000
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            console.log(`[watchdog] [DISCORD] Sent "${title}" (HTTP ${res.statusCode})`);
            resolve(true);
          } else {
            console.error(`[watchdog] [DISCORD] Failed HTTP ${res.statusCode}: ${body.trim()}`);
            resolve(false);
          }
        });
      }
    );

    req.on('error', (err) => {
      console.error(`[watchdog] [DISCORD] Request error: ${err.message}`);
      resolve(false);
    });
    req.on('timeout', () => {
      req.destroy();
      console.error('[watchdog] [DISCORD] Request timed out');
      resolve(false);
    });
    req.write(payload);
    req.end();
  });
}

function httpGet(urlStr, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method: 'GET',
        timeout: timeoutMs
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ statusCode: res.statusCode || 0, body }));
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.end();
  });
}

function dockerGet(path) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: DOCKER_SOCKET, path, method: 'GET', timeout: 4000 },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ statusCode: res.statusCode || 0, body: buf });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('docker socket timeout')));
    req.end();
  });
}

function stripDockerLogHeaders(buf) {
  // Docker multiplexed log stream: 8-byte header per frame (stream type, 0,0,0, uint32 BE len)
  const lines = [];
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const type = buf[offset];
    if (type !== 0 && type !== 1 && type !== 2) {
      // Fallback for TTY / plain stream
      return buf.toString('utf-8').trim();
    }
    const len = buf.readUInt32BE(offset + 4);
    offset += 8;
    if (offset + len > buf.length) break;
    lines.push(buf.subarray(offset, offset + len).toString('utf-8'));
    offset += len;
  }
  return (lines.join('') || buf.toString('utf-8')).trim();
}

async function getRecentContainerLogSnippet(name) {
  try {
    const res = await dockerGet(`/containers/${encodeURIComponent(name)}/logs?stdout=1&stderr=1&tail=6`);
    if (res.statusCode !== 200) return '';
    const text = stripDockerLogHeaders(res.body);
    if (!text) return '';
    const trimmed = text.split('\n').slice(-4).join('\n');
    return trimmed.length > 500 ? trimmed.slice(-500) : trimmed;
  } catch {
    return '';
  }
}

async function reportCondition(key, isFailing, opts) {
  const {
    title,
    detail,
    recoveryTitle,
    recoveryDetail,
    severity = 'alert',
    failsNeeded = CONSECUTIVE_FAILS_TO_ALERT,
    reminderHours = REMINDER_HOURS,
    fields = []
  } = opts;

  const now = Date.now();
  let state = alertState.get(key);
  if (!state) {
    state = { active: false, failCount: 0, lastSentMs: 0, lastTitle: title, lastDetail: detail, severity };
    alertState.set(key, state);
  }

  if (isFailing) {
    state.failCount++;
    state.lastTitle = title;
    state.lastDetail = detail;

    if (!state.active && state.failCount >= failsNeeded) {
      state.active = true;
      state.lastSentMs = now;
      await sendDiscordEmbed({
        title,
        description: detail,
        color: severity === 'warn' ? COLORS.warn : COLORS.alert,
        fields
      });
    } else if (state.active && reminderHours > 0 && now - state.lastSentMs >= reminderHours * 3600 * 1000) {
      state.lastSentMs = now;
      await sendDiscordEmbed({
        title: `Still active: ${title}`,
        description: detail,
        color: severity === 'warn' ? COLORS.warn : COLORS.alert,
        fields
      });
    }
  } else {
    if (state.active) {
      await sendDiscordEmbed({
        title: recoveryTitle || `Recovered: ${state.lastTitle}`,
        description: recoveryDetail || 'Condition has returned to normal.',
        color: COLORS.recover
      });
    }
    state.active = false;
    state.failCount = 0;
  }
}

async function checkPiRelayAndTelemetry(inGrace) {
  let health = null;
  let reachError = null;
  try {
    const res = await httpGet(PI_RELAY_HEALTH_URL, 4000);
    if (res.statusCode !== 200) {
      reachError = `HTTP ${res.statusCode} from ${PI_RELAY_HEALTH_URL}`;
    } else {
      health = JSON.parse(res.body);
      if (health.status !== 'ok') {
        reachError = `pi-relay reported status "${health.status}"`;
      }
    }
  } catch (err) {
    reachError = err.message;
  }

  await reportCondition('pi_relay_down', !!reachError, {
    title: 'pi-relay is unreachable',
    detail: `Health check failed: \`${reachError}\``,
    recoveryTitle: 'pi-relay recovered',
    recoveryDetail: 'Health endpoint is responding `ok` again.'
  });

  if (!health || !health.stats) return;

  const stats = health.stats;
  const obs = stats.latestObservation;
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Telemetry freshness
  if (obs && obs.timestamp) {
    const ageMin = (nowSec - obs.timestamp) / 60;
    const isStale = !inGrace && ageMin > STALE_MINUTES;
    await reportCondition('telemetry_stale', isStale, {
      title: 'No weather readings received',
      detail: `Last packet was **${Math.round(ageMin)} minutes ago** (threshold: ${STALE_MINUTES} min). Check the RTL-SDR USB dongle and outdoor sensor.`,
      recoveryTitle: 'Weather readings resumed',
      recoveryDetail: `Receiving live packets again (last: ${obs.temp_f ?? '--'}°F, ${obs.humidity ?? '--'}% RH).`,
      fields: [
        { name: 'Sensor ID', value: String(obs.sensor_id ?? '--'), inline: true },
        { name: 'Last Temp', value: `${obs.temp_f ?? '--'}°F`, inline: true },
        { name: 'Packets Received', value: String(stats.packetsReceived ?? '--'), inline: true }
      ]
    });

    // 2. Sensor battery
    const lowBat = obs.battery_ok === 0;
    await reportCondition('sensor_low_battery', lowBat, {
      title: 'Outdoor sensor battery low',
      detail: `Sensor **${obs.sensor_id ?? '--'}** (Ch ${obs.channel ?? '?'}) is reporting \`battery_ok = 0\`. Plan to replace the batteries.`,
      recoveryTitle: 'Sensor battery OK',
      recoveryDetail: `Sensor **${obs.sensor_id ?? '--'}** is reporting \`battery_ok = 1\`.`,
      severity: 'warn',
      failsNeeded: 3,
      reminderHours: BATTERY_REMINDER_HOURS
    });
  } else if (!inGrace) {
    await reportCondition('telemetry_stale', true, {
      title: 'No weather readings received yet',
      detail: `\`pi-relay\` has not received any AcuRite packets since startup.`,
      recoveryTitle: 'Weather readings resumed',
      recoveryDetail: 'Receiving live packets again.'
    });
  }

  // 3. Forward errors increasing
  const curErrs = Number(stats.forwardErrors || 0);
  const nowMs = Date.now();
  if (lastForwardErrors !== null && curErrs > lastForwardErrors) {
    forwardErrorEvents.push({ ts: nowMs, delta: curErrs - lastForwardErrors });
  }
  lastForwardErrors = curErrs;
  const errCutoff = nowMs - FORWARD_ERROR_WINDOW_MIN * 60 * 1000;
  forwardErrorEvents = forwardErrorEvents.filter(e => e.ts >= errCutoff);
  const recentErrCount = forwardErrorEvents.reduce((acc, e) => acc + e.delta, 0);

  await reportCondition('forward_errors', recentErrCount >= 3, {
    title: 'pi-relay failing to forward to weather-web',
    detail: `**${recentErrCount}** forward error(s) in the last ${FORWARD_ERROR_WINDOW_MIN} minutes (total: ${curErrs}).`,
    recoveryTitle: 'pi-relay forwarding recovered',
    recoveryDetail: `No new forward errors in the last ${FORWARD_ERROR_WINDOW_MIN} minutes.`,
    severity: 'warn',
    failsNeeded: 1
  });
}

async function checkWeatherWeb() {
  let errMsg = null;
  try {
    const res = await httpGet(WEATHER_WEB_URL, 5000);
    // Auth-protected root returns 303 redirect to /unlock, which means healthy
    if (res.statusCode < 200 || res.statusCode >= 500) {
      errMsg = `HTTP ${res.statusCode}`;
    }
  } catch (err) {
    errMsg = err.message;
  }

  await reportCondition('weather_web_down', !!errMsg, {
    title: 'weather-web is down',
    detail: `GET \`${WEATHER_WEB_URL}\` failed: \`${errMsg}\``,
    recoveryTitle: 'weather-web recovered',
    recoveryDetail: 'Dashboard web server is responding again.'
  });
}

async function checkContainers(inGrace) {
  if (!fs.existsSync(DOCKER_SOCKET)) return;

  let containers;
  try {
    const res = await dockerGet('/containers/json?all=1');
    if (res.statusCode !== 200) {
      console.warn(`[watchdog] Docker API returned HTTP ${res.statusCode}`);
      return;
    }
    containers = JSON.parse(res.body.toString('utf-8'));
  } catch (err) {
    console.warn(`[watchdog] Docker socket error: ${err.message}`);
    return;
  }

  const nowMs = Date.now();
  const flapCutoff = nowMs - FLAP_WINDOW_MINUTES * 60 * 1000;

  for (const targetName of WATCHED_CONTAINERS) {
    const match = containers.find(c =>
      (c.Names || []).some(n => n === `/${targetName}` || n.endsWith(`_${targetName}`))
    );

    if (!match) {
      await reportCondition(`container_missing_${targetName}`, !inGrace, {
        title: `Container missing: ${targetName}`,
        detail: `No container matching \`${targetName}\` was found on the NAS.`,
        recoveryTitle: `Container back: ${targetName}`,
        recoveryDetail: `Container \`${targetName}\` is present again.`
      });
      continue;
    }

    await reportCondition(`container_missing_${targetName}`, false, {
      title: `Container missing: ${targetName}`,
      detail: '',
      recoveryTitle: `Container back: ${targetName}`,
      recoveryDetail: `Container \`${targetName}\` is present again.`
    });

    const displayName = (match.Names?.[0] || targetName).replace(/^\//, '');
    let detailInfo = null;
    try {
      const insp = await dockerGet(`/containers/${match.Id}/json`);
      if (insp.statusCode === 200) {
        detailInfo = JSON.parse(insp.body.toString('utf-8'));
      }
    } catch {}

    const stateStr = detailInfo?.State?.Status || match.State || 'unknown';
    const restartCount = Number(detailInfo?.RestartCount || 0);
    const prevCount = lastRestartCounts.get(targetName);
    lastRestartCounts.set(targetName, restartCount);

    let events = restartEvents.get(targetName) || [];
    if (prevCount !== undefined && restartCount > prevCount) {
      const added = Math.min(restartCount - prevCount, 20);
      for (let i = 0; i < added; i++) events.push(nowMs);
    }
    events = events.filter(ts => ts >= flapCutoff);
    restartEvents.set(targetName, events);

    const isDown = stateStr !== 'running';
    if (isDown) {
      const snippet = await getRecentContainerLogSnippet(displayName);
      const logField = snippet ? [{ name: 'Recent Logs', value: `\`\`\`\n${snippet}\n\`\`\`` }] : [];
      await reportCondition(`container_down_${targetName}`, !inGrace, {
        title: `Container ${stateStr}: ${displayName}`,
        detail: `Status is **${stateStr}** (exit code \`${detailInfo?.State?.ExitCode ?? '?'}\`, restarts: **${restartCount}**).`,
        recoveryTitle: `Container running: ${displayName}`,
        recoveryDetail: `Container \`${displayName}\` is back to \`running\`.`,
        failsNeeded: stateStr === 'restarting' ? 1 : CONSECUTIVE_FAILS_TO_ALERT,
        fields: logField
      });
    } else {
      await reportCondition(`container_down_${targetName}`, false, {
        title: `Container down: ${displayName}`,
        detail: '',
        recoveryTitle: `Container running: ${displayName}`,
        recoveryDetail: `Container \`${displayName}\` is back to \`running\`.`
      });
    }

    const isFlapping = events.length >= FLAP_RESTARTS_THRESHOLD;
    const flapSnippet = isFlapping ? await getRecentContainerLogSnippet(displayName) : '';
    const flapFields = flapSnippet ? [{ name: 'Recent Logs', value: `\`\`\`\n${flapSnippet}\n\`\`\`` }] : [];
    await reportCondition(`container_flap_${targetName}`, isFlapping, {
      title: `Container flapping: ${displayName}`,
      detail: `Restarted **${events.length} time(s)** in the last ${FLAP_WINDOW_MINUTES} minutes (total restarts: **${restartCount}**).${targetName === 'rtl_433' ? ' This usually indicates a flaky RTL-SDR USB connection, cable, or port.' : ''}`,
      recoveryTitle: `Container stabilized: ${displayName}`,
      recoveryDetail: `No restarts on \`${displayName}\` over the last ${FLAP_WINDOW_MINUTES} minutes.`,
      severity: 'warn',
      failsNeeded: 1,
      fields: flapFields
    });
  }
}

async function runChecks() {
  const inGrace = (Date.now() - startedAtMs) / 1000 < STARTUP_GRACE_SEC;
  try {
    await checkPiRelayAndTelemetry(inGrace);
    await checkWeatherWeb();
    await checkContainers(inGrace);
  } catch (err) {
    console.error(`[watchdog] Unexpected check error: ${err.message}`);
  }
}

if (process.argv.includes('--test')) {
  sendDiscordEmbed({
    title: 'Weather Station Watchdog Connected',
    description: 'Discord alerts are active. You will be notified for stale telemetry, container crashes/flapping, forwarding errors, and low sensor battery.',
    color: COLORS.info,
    fields: [
      { name: 'Stale Threshold', value: `${STALE_MINUTES} min`, inline: true },
      { name: 'Check Interval', value: `${CHECK_INTERVAL_SEC} s`, inline: true },
      { name: 'Watched', value: WATCHED_CONTAINERS.join(', '), inline: true }
    ]
  }).then(ok => process.exit(ok ? 0 : 1));
} else {
  const hasWebhook = !!getWebhookUrl();
  console.log(`[watchdog] Started (interval=${CHECK_INTERVAL_SEC}s, stale=${STALE_MINUTES}m, grace=${STARTUP_GRACE_SEC}s, webhook=${hasWebhook ? 'configured' : 'MISSING'})`);
  console.log(`[watchdog] Watching containers: ${WATCHED_CONTAINERS.join(', ')}`);
  runChecks();
  setInterval(runChecks, CHECK_INTERVAL_SEC * 1000);
}
