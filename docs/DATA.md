# Data layer (`transfer-engine/data`)

A small setup around [TanStack Query](https://tanstack.com/query), which the app installs itself
(`@tanstack/react-query`). Nothing of it is copied here.

```ts
import { QueryClient, useQuery } from '@tanstack/react-query';
import { bindSocket, dataDefaults } from 'transfer-engine/data';

const client = new QueryClient({ defaultOptions: dataDefaults });

// once per signed-in outlet; call the returned function on sign-out
const unbind = bindSocket(client, socket, {
  'order:new': [['orders', outletId]],
  'order:updated': [['orders', outletId]],
  'stock:updated': [['stock', outletId]],
});

// in a screen
const orders = useQuery({ queryKey: ['orders', outletId], queryFn: () => api.orders.list(outletId) });
```

## Rules

- **Keys** start with the domain, then the scope: `['orders', outletId, filter]`. Anything that changes the answer
  belongs in the key.
- **Money and stock are never optimistic.** Show success only after the server says so.
- **Optimistic updates** are for small, reversible marks ("done" on a kitchen ticket), and roll back on error.
- **A change made here** (mutation) invalidates its own keys in `onSuccess`; do not rely on the socket echo.
- **Sign-out or outlet switch:** `unbind()` and `client.clear()`.

## Uploads and downloads in a screen

```ts
const send = useMutation({ mutationFn: (files: UploadFile[]) => uploadPackage({ endpoint, files, commit, onProgress }) });
```

Leave the mutation's `retry` at 0: the transfer already retries and waits out a lost network.
