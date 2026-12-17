import { check, sleep } from "k6";
import http from "k6/http";

export const options = {
  stages: [
    { duration: "10s", target: 5 },
    { duration: "15s", target: 20 },
    { duration: "15s", target: 50 },
    { duration: "5s", target: 0 },
  ],
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<250", "p(99)<500"],
  },
};

const BASE_URL = __ENV.API_URL || "http://127.0.0.1:8787";
const TOKEN = __ENV.API_TOKEN || "";
const SEED_COUNT = Number(__ENV.SEED_COUNT || 500);
const HEADERS = TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {};

export default function () {
  const health = http.get(`${BASE_URL}/health`);
  check(health, { "health 200": (r) => r.status === 200 });

  const idx = (__VU * 31 + __ITER) % SEED_COUNT;
  const detail = http.get(`${BASE_URL}/transfers/load-tx-${idx}`, {
    headers: HEADERS,
  });
  check(detail, { "transfer detail 200": (r) => r.status === 200 });

  if (__ITER % 5 === 0) {
    const list = http.get(`${BASE_URL}/transfers`, { headers: HEADERS });
    check(list, { "transfer list 200": (r) => r.status === 200 });
  }

  sleep(0.05);
}
