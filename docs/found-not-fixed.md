# Temuan belum diperbaiki

## server

- **`total_mismatch` tidak sampai ke klien** — untuk badan potongan besar, server menjawab `409` sebelum membaca badannya, sehingga sambungan diputus dan klien hanya melihat error jaringan. Bukti: manual — mulai satu file dengan `total` tertentu, lalu `PUT` potongan 1 MiB ke id yang sama dengan `total` lain lewat `node:http`; hasilnya `ECONNRESET` (lemparannya di `src/server/staging.ts`, `putRange`). Dampak: klien mengulang lima kali lalu melaporkan `network_error`, bukan sebabnya.
