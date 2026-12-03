
import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';

const BASE_URL = 'http://localhost:8080';
const PASSWORD = 'password123';

const users = new SharedArray('test users', function () {
    return Array.from({ length: 100 }, (_, i) => ({
        username: `loaduser${i + 1}`,
        id: i + 1, // CHANGE: replace with actual user IDs
    }));
});

export const options = {
    vus: 1,
    iterations: 50,
};

export default function () {
    const index = __ITER;

    const creator = users[index];
    const other = users[index + 50];

    const jar = http.cookieJar();

    // 1. Login as the creator
    const loginResponse = http.post(
        `${BASE_URL}/auth/login`,
        JSON.stringify({
            username: creator.username,
            password: PASSWORD,
        }),
        {
            headers: {
                'Content-Type': 'application/json',
            },
        }
    );

    const loginOk = check(loginResponse, {
        'login successful': (r) => r.status === 200,
    });

    if (!loginOk) {
        console.error(`Login failed: ${creator.username} - ${loginResponse.status}`);
        return;
    }

    // 2. Create direct conversation
    const conversationResponse = http.post(
        `${BASE_URL}/conversations/direct`,
        JSON.stringify({
            userId: other.id,
        }),
        {
            headers: {
                'Content-Type': 'application/json',
            },
        }
    );

    const conversationOk = check(conversationResponse, {
        'conversation created': (r) => r.status === 200,
    });

    if (!conversationOk) {
        console.error(
            `Conversation failed: ${creator.username} -> ${other.username}: ${conversationResponse.body}`
        );
        return;
    }

    const conversation = conversationResponse.json();

    console.log(
        `Created conversation ${conversation.id}: ${creator.username} <-> ${other.username}`
    );

    // 3. Logout
    http.post(`${BASE_URL}/auth/logout`);
}
