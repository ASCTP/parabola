# Chat bot demo (in progress)

`src/bot.ts` verifies a webhook, routes it to channels by type, route and amount, threads updates
for one transfer and skips repeats. There is no real chat client, server or configuration loader
yet, and state is kept in memory.
