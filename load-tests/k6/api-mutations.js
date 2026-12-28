import { check, sleep } from "k6";
import http from "k6/http";

export const options = {
  stages: [
    { duration: "10s", target: 2 },
    { duration: "15s", target: 5 },
    { duration: "10s", target: 10 },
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
const HEADERS = {
  "Content-Type": "application/json",
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
};

export default function () {
  const idx = (__VU * 17 + __ITER) % SEED_COUNT;
  const burnHash = `0x${idx.toString(16).padStart(64, "0")}`;
  const res = http.post(
    `${BASE_URL}/transfers/load-tx-${idx}/reconcile`,
    JSON.stringify({ burnTxHash: burnHash }),
    { headers: HEADERS },
  );
  check(res, { "reconcile 200": (r) => r.status === 200 });
  sleep(0.2);
}
