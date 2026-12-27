# Peta engine: upload-engine

Mengirim sekumpulan berkas dari aplikasi ke server, tahan terhadap sambungan yang jelek. Engine tidak tahu isi berkasnya:
aplikasi pemakai yang menentukan siapa boleh mengirim, ke folder mana, dan kapan hasilnya sah.

Kontrak: [PROTOCOL.md](../docs/PROTOCOL.md). Cara memasang: [INTEGRATION.md](../docs/INTEGRATION.md). Angka hasil ukur:
[EXPERIMENTS.md](../docs/EXPERIMENTS.md).

## Bisa apa

**Menghemat kiriman**
- Berkas yang sudah ada di server tidak dikirim lagi.
- Berkas besar dipotong; setelah gagal, hanya potongan yang belum sampai yang dikirim.

**Bertahan saat sambungan jelek**
- Internet putus: menunggu sampai tersambung atau dibatalkan, tanpa menghabiskan jatah ulang.
- Permintaan yang macet diputus dan diulang. Error jaringan, 408, 429, dan 5xx diulang; aturannya bisa diganti aplikasi.
- Upload yang sama boleh masuk lagi walaupun kunci lamanya belum lepas. Kunci yang hilang di tengah membuat upload
  mulai lagi dari `begin`.

**Tertib**
- Satu upload per tujuan; panggilan berikutnya dari halaman yang sama menunggu giliran.
- Versi lama tetap dipakai sampai versi baru lolos pemeriksaan aplikasi.
- Berkas besar yang namanya berupa sidik isi diperiksa keutuhannya.
- Progres melaporkan jumlah terkirim, kecepatan, jumlah koneksi, dan keadaan (menunggu, mengirim, mengulang, dijeda).

**Juga bisa dipakai tanpa protokolnya:** `resilientRequest` untuk satu permintaan biasa (form, satu foto).

## Belum bisa dan titik lemah

- **Hanya mengirim.** Menyajikan atau mengunduh berkas urusan aplikasi pemakai.
- **Satu proses server.** Kunci disimpan di memori proses; dua server atau lebih di belakang satu alamat tidak saling tahu.
- **Server hanya untuk Express.** Bagian folder (`staging.ts`) terpisah dari Express, tetapi adaptor lain belum ada.
- **Lanjut setelah halaman ditutup butuh berkas yang sama dipilih lagi.** Antrean dan status tidak disimpan di browser,
  dan antrean tidak menyeberang tab.
- **Penyimpanan akhir bisa jalan dua kali** bila jawabannya hilang: `validate` dan `afterSwap` harus aman diulang.
- **Pergantian versi memakai dua `rename`.** Di antara keduanya folder aktif sesaat tidak ada.
- **Deteksi offline mengikuti browser.** Bila browser keliru menganggap internet mati, upload menunggu sampai dibatalkan.
  Bila browser menganggap hidup padahal mati, yang berlaku jatah ulang biasa.
- **Deteksi macet mati pada transport `fetch`**, karena `fetch` tidak melaporkan progres kirim.
- **`Retry-After` dari server tidak dibaca.**
- **`owner` bukan rahasia.** Hak akses sepenuhnya di `resolve`; klien tanpa `owner` tidak diperiksa pemiliknya.
- **`contentId` memuat seluruh berkas ke memori** untuk menghitung sidiknya.
- **Tes berjalan lewat Node.** Transport browser (`xhrTransport`) dan kejadian online/offline asli tidak punya tes.
- Temuan yang belum diperbaiki: [found-not-fixed.md](../docs/found-not-fixed.md).
