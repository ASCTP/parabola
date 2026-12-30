import { check, sleep } from "k6";
import http from "k6/http";

export const options = {
  stages: [
    { duration: "10s", target: 5 },
    { duration: "15s", target: 15 },
    { duration: "15s", target: 30 },
    { duration: "5s", target: 0 },
  ],
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<250", "p(99)<500"],
  },
};

const STORE_URL = __ENV.STORE_URL || "http://127.0.0.1:8788";
const TOKEN = __ENV.STORE_TOKEN || "";
const SEED_COUNT = Number(__ENV.SEED_COUNT || 500);
const HEADERS = {
  "Content-Type": "application/json",
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
};

export default function () {
  const key = `load-tx-${(__VU * 13 + __ITER) % SEED_COUNT}`;
  const owner = `worker-${__VU}-${__ITER}`;

  const claim = http.post(
    `${STORE_URL}/transfers/${key}/claim`,
    JSON.stringify({ owner, leaseMs: 10000 }),
    { headers: HEADERS },
  );
  check(claim, { "claim 200": (r) => r.status === 200 });

  const claimed = claim.status === 200 && claim.json("acquired") === true;
  if (claimed) {
    const renew = http.post(
      `${STORE_URL}/transfers/${key}/renew`,
      JSON.stringify({ owner, leaseMs: 10000 }),
      { headers: HEADERS },
    );
    check(renew, { "renew 200": (r) => r.status === 200 });

    const release = http.post(
      `${STORE_URL}/transfers/${key}/release`,
      JSON.stringify({ owner }),
      { headers: HEADERS },
    );
    check(release, { "release 204": (r) => r.status === 204 });
  }

  sleep(0.05);
}
