# Checkout demo (in progress)

`src/orders.ts` decides when an order is paid: only from a signed `transfer.minted` webhook whose
recipient and reference match. The server and checkout component are not built yet, and order state
is kept in memory.
