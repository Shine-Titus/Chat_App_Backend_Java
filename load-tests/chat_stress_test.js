import http from 'k6/http';
import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

// ===========================================================================
// BREAKPOINT TEST
//   warm-up -> [stage, cooldown] x N
// Each stage holds a fixed message rate; the cooldown drops to a low rate so
// any backlog drains before the next stage. A verdict table prints at the end.
//
// Just run:  k6 run chat_breakpoint_test.js
// ===========================================================================

// ---- Environment ----------------------------------------------------------
const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const WS_URL = __ENV.WS_URL || 'ws://localhost:8080/ws';
const ORIGIN = __ENV.ORIGIN || 'http://localhost:5173';

const TOTAL_USERS = Number(__ENV.USERS || 100);
const TOTAL_CONVERSATIONS = Number(__ENV.CONVERSATIONS || 50);
const FIRST_USER_ID = Number(__ENV.FIRST_USER_ID || 1);
const FIRST_CONVO_ID = Number(__ENV.FIRST_CONVO_ID || 1);
const PASSWORD = __ENV.PASSWORD || 'password123';
const RECIPIENTS_PER_MSG = TOTAL_USERS / TOTAL_CONVERSATIONS; // users per conversation

// ---- Schedule (rates are msgs per USER per second; total = rate * USERS) ---
const WARMUP_RATE = Number(__ENV.WARMUP_RATE || 2); // 200 msg/s
const WARMUP_MS = Number(__ENV.WARMUP_SEC || 60) * 1000;

// 3..12 -> 300, 400, ... 1200 msg/s with 100 users
const STAGE_RATES = (__ENV.RATES || '3,4,5,6,7,8,9,10,11,12')
  .split(',')
  .map(Number);
const STAGE_MS = Number(__ENV.STAGE_SEC || 45) * 1000;

const COOLDOWN_RATE = Number(__ENV.COOLDOWN_RATE || 0.5); // 50 msg/s
const COOLDOWN_MS = Number(__ENV.COOLDOWN_SEC || 15) * 1000;

const CONNECT_MS = Number(__ENV.CONNECT_SEC || 20) * 1000; // login + connect window
const GRACE_MS = Number(__ENV.GRACE_SEC || 20) * 1000; // drain after last phase

// ---- Pass/fail definition of a "sustained" stage --------------------------
const P95_LIMIT_MS = Number(__ENV.P95_LIMIT_MS || 500);
const MAX_LIMIT_MS = Number(__ENV.MAX_LIMIT_MS || 3000);
const MIN_ECHO_RATE = Number(__ENV.MIN_ECHO_RATE || 0.99);

// ---- Build the phase list -------------------------------------------------
const PHASES = [];
PHASES.push({ name: 'warmup', rate: WARMUP_RATE, ms: WARMUP_MS, load: false });
STAGE_RATES.forEach((r, i) => {
  PHASES.push({ name: `s${i + 1}`, rate: r, ms: STAGE_MS, load: true });
  PHASES.push({ name: `cd${i + 1}`, rate: COOLDOWN_RATE, ms: COOLDOWN_MS, load: false });
});
const TOTAL_SEND_MS = PHASES.reduce((a, p) => a + p.ms, 0);

const MAX_DURATION_S =
  Math.ceil((CONNECT_MS + TOTAL_SEND_MS + GRACE_MS) / 1000) + 90;

// ---- Metrics (message metrics are tagged stage=<phase name>) --------------
const loginSuccess = new Rate('login_success');
const wsHandshakeSuccess = new Rate('ws_handshake_success');
const stompConnectSuccess = new Rate('stomp_connect_success');

const messagesSent = new Counter('messages_sent');
const messagesReceived = new Counter('messages_received');
const duplicateMessages = new Counter('duplicate_messages');
const sendFailures = new Counter('send_failures');
const stompErrors = new Counter('stomp_errors');
const unexpectedClose = new Counter('ws_unexpected_close');

const messageDeliveryLatency = new Trend('message_delivery_latency_ms');
const selfEchoRate = new Rate('self_echo_rate');

// ---- Options / thresholds --------------------------------------------------
const thresholds = {
  login_success: ['rate>0.99'],
  ws_handshake_success: ['rate>0.99'],
  stomp_connect_success: ['rate>0.99'],
  ws_unexpected_close: ['count==0'],
};
PHASES.filter((p) => p.load).forEach((p) => {
  thresholds[`message_delivery_latency_ms{stage:${p.name}}`] = [
    `p(95)<${P95_LIMIT_MS}`,
    `max<${MAX_LIMIT_MS}`,
  ];
  thresholds[`self_echo_rate{stage:${p.name}}`] = [`rate>${MIN_ECHO_RATE}`];
  thresholds[`messages_sent{stage:${p.name}}`] = ['count>=0'];
  thresholds[`messages_received{stage:${p.name}}`] = ['count>=0'];
});

export const options = {
  scenarios: {
    chat_load: {
      executor: 'per-vu-iterations',
      vus: TOTAL_USERS,
      iterations: 1,
      maxDuration: `${MAX_DURATION_S}s`,
      gracefulStop: '15s',
    },
  },
  thresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
};

export function setup() {
  const testStart = Date.now();
  console.log(
    `Users=${TOTAL_USERS}, conversations=${TOTAL_CONVERSATIONS}. ` +
      `Total send time ${Math.round(TOTAL_SEND_MS / 1000)}s`
  );
  PHASES.forEach((p) =>
    console.log(
      `  ${p.name}: ~${Math.round(p.rate * TOTAL_USERS)} msg/s for ${p.ms / 1000}s`
    )
  );
  return { testStart };
}

// ---- Helpers -----------------------------------------------------------------
function getCookieHeader(response) {
  const cookies = response.cookies || {};
  const parts = [];
  for (const name in cookies) {
    const values = cookies[name];
    if (values && values.length > 0) {
      parts.push(`${name}=${values[0].value}`);
    }
  }
  return parts.join('; ');
}

function createStompSendFrame(conversationId, userId, token) {
  const payload = {
    senderId: userId,
    conversationId: conversationId,
    content: token,
    type: 'TEXT',
  };
  return (
    'SEND\n' +
    'destination:/app/chat\n' +
    'content-type:application/json\n' +
    '\n' +
    JSON.stringify(payload) +
    '\u0000'
  );
}

function phaseAt(elapsedMs) {
  let acc = 0;
  for (const p of PHASES) {
    if (elapsedMs < acc + p.ms) {
      return p;
    }
    acc += p.ms;
  }
  return null;
}

const TOKEN_REGEX = /^LT\|user=(\d+)\|seq=(\d+)\|ts=(\d+)\|stage=(\w+)$/;

// ---- Main ----------------------------------------------------------------------
export default function (data) {
  const vu = __VU;
  const testStart = data.testStart;
  const sendStart = testStart + CONNECT_MS;
  const sendEnd = sendStart + TOTAL_SEND_MS;
  const closeAt = sendEnd + GRACE_MS;

  const userId = FIRST_USER_ID + (vu - 1);
  const username = `loaduser${vu}`;
  const conversationId = FIRST_CONVO_ID + ((vu - 1) % TOTAL_CONVERSATIONS);

  // Spread logins over ~60% of the connect window.
  sleep(((vu - 1) / TOTAL_USERS) * ((CONNECT_MS * 0.6) / 1000));

  const loginResponse = http.post(
    `${BASE_URL}/auth/login`,
    JSON.stringify({ username, password: PASSWORD }),
    {
      headers: { 'Content-Type': 'application/json' },
      tags: { name: 'login' },
    }
  );

  const loginOK = check(loginResponse, {
    'login status is 200': (r) => r.status === 200,
  });
  loginSuccess.add(loginOK);

  if (!loginOK) {
    console.error(`${username}: login failed. Status=${loginResponse.status}`);
    return;
  }

  const cookieHeader = getCookieHeader(loginResponse);
  if (!cookieHeader) {
    console.error(`${username}: no session cookie found`);
    return;
  }

  let stompConnected = false;
  let socketOpened = false;
  let closedByUs = false;

  let sequence = 0;
  let sentCount = 0;

  const sentTokens = {}; // token -> stage name
  const receivedTokens = {};

  const response = ws.connect(
    WS_URL,
    {
      headers: { Cookie: cookieHeader, Origin: ORIGIN },
      tags: { name: 'chat_websocket' },
    },
    function (socket) {
      socket.on('open', function () {
        socketOpened = true;
        socket.send(
          'CONNECT\n' +
            'accept-version:1.2,1.1,1.0\n' +
            'heart-beat:0,0\n' +
            '\n' +
            '\u0000'
        );
      });

      function startPublishing() {
        let nextSendAt =
          Math.max(Date.now(), sendStart) +
          Math.random() * (1000 / PHASES[0].rate);

        function tick() {
          const now = Date.now();
          const phase = phaseAt(now - sendStart);
          if (!phase) {
            return;
          }

          sequence++;
          const token = `LT|user=${userId}|seq=${sequence}|ts=${now}|stage=${phase.name}`;

          try {
            socket.send(createStompSendFrame(conversationId, userId, token));
            sentTokens[token] = phase.name;
            sentCount++;
            messagesSent.add(1, { stage: phase.name });
          } catch (error) {
            sendFailures.add(1, { stage: phase.name });
            console.error(`${username}: send failed: ${error}`);
          }

          const intervalMs = 1000 / phase.rate;
          nextSendAt += intervalMs;
          const after = Date.now();
          if (nextSendAt < after - intervalMs) {
            nextSendAt = after; // fell behind: resync instead of bursting
          }
          socket.setTimeout(tick, Math.max(1, nextSendAt - after));
        }

        socket.setTimeout(tick, Math.max(1, nextSendAt - Date.now()));
      }

      let frameBuffer = '';

      socket.on('message', function (rawData) {
        frameBuffer += String(rawData);
        const frames = frameBuffer.split('\u0000');
        frameBuffer = frames.pop();

        for (const frame of frames) {
          if (!frame.trim()) {
            continue;
          }
          const separator = frame.indexOf('\n\n');
          if (separator === -1) {
            continue;
          }

          const commandAndHeaders = frame.substring(0, separator);
          const body = frame.substring(separator + 2);
          const command = commandAndHeaders.split('\n')[0].trim();

          if (command === 'CONNECTED') {
            if (stompConnected) {
              continue;
            }
            stompConnected = true;

            socket.send(
              'SUBSCRIBE\n' +
                'id:sub-0\n' +
                'destination:/user/queue/messages\n' +
                'ack:auto\n' +
                '\n' +
                '\u0000'
            );

            startPublishing();

            socket.setTimeout(function () {
              closedByUs = true;
              socket.close();
            }, Math.max(1, closeAt - Date.now()));
          }

          if (command === 'MESSAGE') {
            let message;
            try {
              message = JSON.parse(body);
            } catch (error) {
              console.error(`${username}: could not parse MESSAGE body`);
              continue;
            }

            const content = message.content || '';
            const match = content.match(TOKEN_REGEX);
            if (!match) {
              continue;
            }

            const sentTimestamp = Number(match[3]);
            const stageTag = match[4]; // phase the message was SENT in

            messagesReceived.add(1, { stage: stageTag });
            messageDeliveryLatency.add(Date.now() - sentTimestamp, {
              stage: stageTag,
            });

            if (receivedTokens[content]) {
              duplicateMessages.add(1, { stage: stageTag });
            } else {
              receivedTokens[content] = true;
            }
          }

          if (command === 'ERROR') {
            stompErrors.add(1);
            console.error(`${username}: STOMP ERROR: ${body}`);
          }
        }
      });

      socket.on('error', function (error) {
        console.error(`${username}: WebSocket error: ${error}`);
      });

      socket.on('close', function () {
        if (!closedByUs) {
          unexpectedClose.add(1);
          console.error(`${username}: socket closed unexpectedly`);
        }
      });
    }
  );

  const handshakeOK = response && response.status === 101;
  wsHandshakeSuccess.add(handshakeOK);
  stompConnectSuccess.add(stompConnected);

  if (!handshakeOK) {
    console.error(
      `${username}: WebSocket handshake failed. ` +
        `Status=${response ? response.status : 'no response'}`
    );
  }
  if (!socketOpened) {
    console.error(`${username}: WebSocket never opened`);
  }

  // Each message must be echoed back to its sender.
  for (const token in sentTokens) {
    selfEchoRate.add(!!receivedTokens[token], { stage: sentTokens[token] });
  }
}

// ---- Summary: per-stage verdict table -----------------------------------------
function val(data, metric, key) {
  const m = data.metrics[metric];
  return m && m.values && m.values[key] !== undefined ? m.values[key] : null;
}

function pad(s, n) {
  s = String(s);
  while (s.length < n) {
    s += ' ';
  }
  return s;
}

export function handleSummary(data) {
  const rows = [];
  let firstFail = null;
  let lastGood = null;

  PHASES.filter((p) => p.load).forEach((p) => {
    const lat = `message_delivery_latency_ms{stage:${p.name}}`;
    const sent = val(data, `messages_sent{stage:${p.name}}`, 'count');
    const recv = val(data, `messages_received{stage:${p.name}}`, 'count');
    const echo = val(data, `self_echo_rate{stage:${p.name}}`, 'rate');
    const p50 = val(data, lat, 'med');
    const p95 = val(data, lat, 'p(95)');
    const max = val(data, lat, 'max');

    const pass =
      p95 !== null &&
      p95 < P95_LIMIT_MS &&
      max < MAX_LIMIT_MS &&
      echo !== null &&
      echo > MIN_ECHO_RATE;

    if (pass && firstFail === null) {
      lastGood = p;
    }
    if (!pass && firstFail === null) {
      firstFail = p;
    }

    rows.push({
      stage: p.name,
      target_msgs_per_s: Math.round(p.rate * TOTAL_USERS),
      sent,
      received: recv,
      delivered_pct: echo === null ? null : Math.round(echo * 1000) / 10,
      p50_ms: p50,
      p95_ms: p95,
      max_ms: max,
      verdict: pass ? 'PASS' : 'FAIL',
    });
  });

  let text = '\n==== BREAKPOINT RESULTS ====\n';
  text +=
    `Pass = p95 < ${P95_LIMIT_MS} ms, max < ${MAX_LIMIT_MS} ms, ` +
    `delivered > ${MIN_ECHO_RATE * 100}%\n\n`;
  text +=
    pad('stage', 7) + pad('msg/s', 8) + pad('sent', 8) + pad('recv', 8) +
    pad('deliv%', 8) + pad('p50', 8) + pad('p95', 9) + pad('max', 9) + 'verdict\n';
  rows.forEach((r) => {
    text +=
      pad(r.stage, 7) + pad(r.target_msgs_per_s, 8) + pad(r.sent, 8) +
      pad(r.received, 8) + pad(r.delivered_pct, 8) + pad(r.p50_ms, 8) +
      pad(r.p95_ms === null ? '-' : Math.round(r.p95_ms), 9) +
      pad(r.max_ms === null ? '-' : Math.round(r.max_ms), 9) + r.verdict + '\n';
  });
  text += '\n';
  text += lastGood
    ? `Last PASSING stage : ${lastGood.name} (~${Math.round(lastGood.rate * TOTAL_USERS)} msg/s)\n`
    : 'No stage passed.\n';
  text += firstFail
    ? `FIRST FAILING stage: ${firstFail.name} (~${Math.round(firstFail.rate * TOTAL_USERS)} msg/s)\n`
    : 'No stage failed: raise RATES to find the limit.\n';
  text +=
    `ws_unexpected_close=${val(data, 'ws_unexpected_close', 'count')}, ` +
    `stomp_errors=${val(data, 'stomp_errors', 'count')}, ` +
    `send_failures=${val(data, 'send_failures', 'count')}, ` +
    `duplicates=${val(data, 'duplicate_messages', 'count')}\n`;
  text += 'Note: stages after the first FAIL may be affected by the leftover backlog.\n';

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = { stdout: text };
  out[`results_${stamp}.json`] = JSON.stringify(rows, null, 2);
  out[`full_summary_${stamp}.json`] = JSON.stringify(data, null, 2);
  return out;
}