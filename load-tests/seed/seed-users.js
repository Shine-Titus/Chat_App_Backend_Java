
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const PASSWORD = __ENV.TEST_PASSWORD || 'password123';

export const options = {
    vus: 1,
    iterations: 250,
};

export default function () {
    const userNumber = __ITER + 1;

    const payload = JSON.stringify({
        username: `loaduser${userNumber}`,
        password: PASSWORD,
        mobile: `8122990592`,

    });

    const response = http.post(
        `${BASE_URL}/auth/register`,
        payload,
        {
            headers: {
                'Content-Type': 'application/json',
            },
        }
    );

    const success = check(response, {
        'user registered': (r) =>
            r.status === 200 || r.status === 201,
    });

    if (!success) {
        console.log(
            `Registration failed for loaduser${userNumber}: ` +
            `status=${response.status}, body=${response.body}`
        );
    }

    sleep(0.1);
}
