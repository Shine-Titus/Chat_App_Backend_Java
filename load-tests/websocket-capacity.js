
import http from 'k6/http';
import ws from 'k6/ws';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

// --------------------------------------------------
// Configuration
// --------------------------------------------------

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const WS_URL = __ENV.WS_URL || 'ws://localhost:8080/ws';

const USER_PREFIX = __ENV.USER_PREFIX || 'loaduser';
const PASSWORD = __ENV.PASSWORD || 'your-password';

const ORIGIN = 'http://localhost:5173';

const HOLD_MS = Number(__ENV.HOLD_MS || 240000);
const STOMP_TIMEOUT_MS = 10000;

// --------------------------------------------------
// Custom metrics
// --------------------------------------------------

const loginSuccess = new Rate('login_success');

const wsHandshakeSuccess = new Rate(
    'websocket_handshake_success'
);

const stompSuccess = new Rate(
    'stomp_connection_success'
);

const stompFailure = new Counter(
    'stomp_connection_failure'
);

const websocketConnectionTime = new Trend(
    'websocket_connection_time'
);

const stompConnectionTime = new Trend(
    'stomp_connection_time'
);

// --------------------------------------------------
// Load profile
// --------------------------------------------------

export const options = {
    scenarios: {
        websocket_capacity: {
            executor: 'ramping-vus',
            startVUs: 0,

            stages: [
                { duration: '20s', target: 5 },
                { duration: '20s', target: 25 },
                { duration: '20s', target: 50 },
                { duration: '20s', target: 100 },
                { duration: '120s', target: 100 },
                { duration: '20s', target: 0 },
            ],

            gracefulRampDown: '10s',
        },
    },

    thresholds: {
        login_success: ['rate>0.99'],
        websocket_handshake_success: ['rate>0.99'],
        stomp_connection_success: ['rate>0.99'],
    },
};

// --------------------------------------------------
// Cookie extraction
// --------------------------------------------------

function getCookieHeader(response) {
    const cookies = response.cookies;
    const cookiePairs = [];

    for (const name in cookies) {
        const values = cookies[name];

        if (values && values.length > 0) {
            cookiePairs.push(
                `${name}=${values[0].value}`
            );
        }
    }

    return cookiePairs.join('; ');
}

// --------------------------------------------------
// Main test
// --------------------------------------------------

export default function () {

    // Every VU gets its own account.
    // Your application invalidates previous sessions
    // when the same user logs in elsewhere.

    const username = `${USER_PREFIX}${__VU}`;

    // ----------------------------------------------
    // Step 1: Login
    // ----------------------------------------------

    const loginResponse = http.post(
        `${BASE_URL}/auth/login`,

        JSON.stringify({
            username: username,
            password: PASSWORD,
        }),

        {
            headers: {
                'Content-Type': 'application/json',
            },
        }
    );

    const loggedIn = check(loginResponse, {
        'login returns 200': (r) => r.status === 200,
    });

    loginSuccess.add(loggedIn);

    if (!loggedIn) {
        console.error(
            `Login failed for ${username}: ${loginResponse.status}`
        );
        return;
    }

    // ----------------------------------------------
    // Step 2: Extract session cookie
    // ----------------------------------------------

    const cookieHeader = getCookieHeader(loginResponse);

    if (!cookieHeader) {
        console.error(
            `No session cookie received for ${username}`
        );
        return;
    }

    // ----------------------------------------------
    // Step 3: WebSocket + STOMP connection
    // ----------------------------------------------

    let handshakeRecorded = false;
    let stompRecorded = false;
    let stompConnected = false;

    const startedAt = Date.now();

    ws.connect(
        WS_URL,

        {
            headers: {
                Cookie: cookieHeader,
                Origin: ORIGIN,
            },
        },

        function (socket) {

            // --------------------------------------
            // WebSocket handshake succeeded
            // --------------------------------------

            socket.on('open', function () {

                if (!handshakeRecorded) {
                    wsHandshakeSuccess.add(true);

                    websocketConnectionTime.add(
                        Date.now() - startedAt
                    );

                    handshakeRecorded = true;
                }

                // ----------------------------------
                // Send STOMP CONNECT frame
                // ----------------------------------

                const connectFrame =
                    'CONNECT\n' +
                    'accept-version:1.2,1.1,1.0\n' +
                    'heart-beat:0,0\n' +
                    '\n' +
                    '\u0000';

                socket.send(connectFrame);

                // ----------------------------------
                // STOMP connection timeout
                // ----------------------------------

                socket.setTimeout(function () {

                    if (!stompConnected) {

                        if (!stompRecorded) {
                            stompSuccess.add(false);
                            stompRecorded = true;
                        }

                        stompFailure.add(1);

                        console.error(
                            `STOMP connection timed out: ${username}`
                        );

                        socket.close();
                    }

                }, STOMP_TIMEOUT_MS);
            });

            // --------------------------------------
            // Receive server messages
            // --------------------------------------

            socket.on('message', function (message) {

                // STOMP successfully connected
                if (
                    message.startsWith('CONNECTED') &&
                    !stompConnected
                ) {

                    stompConnected = true;

                    if (!stompRecorded) {
                        stompSuccess.add(true);
                        stompRecorded = true;
                    }

                    stompConnectionTime.add(
                        Date.now() - startedAt
                    );

                    console.log(
                        `STOMP connected: ${username}`
                    );
                }

                // Server rejected STOMP connection
                if (message.startsWith('ERROR')) {

                    if (!stompRecorded) {
                        stompSuccess.add(false);
                        stompRecorded = true;
                    }

                    stompFailure.add(1);

                    console.error(
                        `STOMP error for ${username}: ${message}`
                    );

                    socket.close();
                }
            });

            // --------------------------------------
            // WebSocket errors
            // --------------------------------------

            socket.on('error', function (error) {

                if (!handshakeRecorded) {
                    wsHandshakeSuccess.add(false);
                    handshakeRecorded = true;
                }

                if (!stompRecorded) {
                    stompSuccess.add(false);
                    stompRecorded = true;
                }

                stompFailure.add(1);

                console.error(
                    `WebSocket error for ${username}: ${error.error()}`
                );
            });

            // --------------------------------------
            // Unexpected connection closure
            // --------------------------------------

            socket.on('close', function () {

                if (!handshakeRecorded) {
                    wsHandshakeSuccess.add(false);
                    handshakeRecorded = true;
                }

                if (!stompRecorded) {
                    stompSuccess.add(false);
                    stompRecorded = true;
                    stompFailure.add(1);
                }
            });

            // --------------------------------------
            // Hold connection open
            // --------------------------------------

            socket.setTimeout(function () {

                socket.close();

            }, HOLD_MS);
        }
    );
}
