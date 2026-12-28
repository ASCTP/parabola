import { check, sleep } from "k6";
import http from "k6/http";

export const options = {
  stages: [
    { duration: "10s", target: 10 },
    { duration: "15s", target: 30 },
    { duration: "15s", target: 60 },
    { duration: "5s", target: 0 },
  ],
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<300", "p(99)<600"],
  },
};

const BASE_URL = __ENV.API_URL || "http://127.0.0.1:8787";
const TOKEN = __ENV.API_TOKEN || "";
const SEED_COUNT = Number(__ENV.SEED_COUNT || 500);
const HEADERS = TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};

export default function () {
  const key = `load-tx-${(__VU + __ITER) % SEED_COUNT}`;
  const res = http.get(`${BASE_URL}/transfers/${key}`, { headers: HEADERS });
  check(res, { "client poll 200": (r) => r.status === 200 });
  sleep(0.1);
}
