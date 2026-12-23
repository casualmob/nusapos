# NUSAPOS v2.9 — Aplikasi Kasir (POS) Offline-First & Multi-Cabang

**NUSAPOS** adalah aplikasi kasir (*Point of Sale*) Android & Web berbasis **Offline-First** dengan sinkronisasi dan backup otomatis ke **Google Drive pribadi milik pemilik toko** — gratis tanpa biaya sewa server bulanan.

Dirancang untuk **UMKM, warung, kafe, dan toko ritel** (1–5 cabang), dengan kode sumber yang dipublikasikan secara terbatas hanya untuk referensi belajar arsitektur **React + Vite + Capacitor 8 + SQLite/IndexedDB + Native Android Plugins** (tidak untuk dimodifikasi, didistribusikan ulang, atau dijual ulang tanpa izin tertulis).

---

## Unduh Aplikasi (Untuk Pelaku Usaha)

- **Android APK (v2.9.0):** [Download NUSAPOS.apk](https://github.com/casualmob/nusapos/releases/latest/download/NUSAPOS.apk)
- **Halaman Resmi & Kebijakan Privasi:** [https://casualmob.github.io/](https://casualmob.github.io/)
- **Web resmi NUSSAPOS:** [NUSAPOS Official Page](https://nusaofficial.pages.dev/)

### Cara Instalasi & Mulai Pakai (3 Langkah)
1. Unduh file **`NUSAPOS.apk`** dari halaman **Releases**, lalu pasang di HP/tablet Android *(izinkan opsi "Instal dari sumber tidak dikenal" jika diminta)*.
2. Buka aplikasi dan **Masuk dengan Akun Google** untuk membuat toko baru (atau otomatis memulihkan data toko dari Google Drive jika sebelumnya sudah dipakai di perangkat lain).
3. Atur produk, harga modal (HPP), dan hubungkan **Printer Thermal Bluetooth (58mm/80mm)** yang sudah di-pair di Pengaturan Bluetooth HP — langsung siap jualan bahkan saat internet mati.

---

## Fitur Utama v2.9

- **100% Offline-First:** Transaksi kasir, stok, shift, dan cetak struk tetap berjalan penuh tanpa koneksi internet (SQLite native di Android & IndexedDB di Web).
- **Sinkronisasi & Backup Google Drive Pribadi:** Data toko tersimpan aman di Google Drive milik pemilik usaha sendiri (hanya menggunakan izin minimal `drive.file`), mendukung login lintas perangkat dan isolasi multi-kasir per perangkat.
- **Multi-Cabang & Kontrol Akses:** Kelola beberapa cabang, akun kasir per cabang, dan pindah cabang dengan verifikasi PIN Admin yang portabel lintas perangkat.
- **Printer Thermal Bluetooth Native Android (Classic SPP):** Cetak struk pelanggan, struk dapur, label barcode, dan cetak mutasi shift ringkas (metode pembayaran & total pendapatan) langsung dari APK.
- **Laporan Lengkap PDF & Excel (CSV):** Export laporan penjualan produk, laporan transaksi lengkap dengan rincian item, serta laporan manajemen shift langsung ke penyimpanan HP & menu Bagikan Android.
- **Dashboard Admin & Estimasi Laba Akurat:** Input Harga Modal / HPP per produk, perhitungan laba bersih tanpa memasukkan pajak/service charge, serta pemantauan stok kritis.
- **Kustomisasi Identitas Toko:** Logo aplikasi, gambar QRIS, nomor rekening, serta format & logo struk global maupun per cabang — semuanya ikut tersinkron ke Google Drive.

---

## Panduan Developer (Untuk Belajar & Kontribusi)

### Arsitektur Teknis
- **Frontend:** React 19, TypeScript, Tailwind CSS v4, Vite 8
- **Mobile Runtime:** Capacitor 8 (`@capacitor/android`, `@capacitor-community/sqlite`, `@capacitor/filesystem`, `@capacitor/share`)
- **Native Android Plugins (Java, tanpa Firebase):**
  - `NusaPosGoogleAuthPlugin.java` — Google Account Picker & Play Services AuthorizationClient
  - `NusaPosBluetoothPrinterPlugin.java` — Bluetooth Classic SPP (RFCOMM) untuk printer thermal ESC/POS
- **Testing:** Node.js 22 native test runner (`tsx --test`) dengan 100+ automated unit & integration tests

### Menjalankan Secara Lokal
```bash
npm install --legacy-peer-deps
npm run dev
```

### Menjalankan Automated Test Suite
```bash
npx tsx --test $(find src -name '*.test.ts' | sort)
```

### Build Production & Sync Android
```bash
npm run build
npx cap sync android
```

### Mengganti Google OAuth Client ID (Jika Fork Repo)
1. Buat project di [Google Cloud Console](https://console.cloud.google.com/), aktifkan **Google Drive API**, dan atur **OAuth Consent Screen** dengan scope `openid`, `email`, `profile`, dan `https://www.googleapis.com/auth/drive.file`.
2. Buat **Web OAuth Client ID** dan **Android OAuth Client ID** (`com.nusapos.app` + SHA-1 keystore Anda) di **1 Google Cloud Project yang sama**.
3. Set environment variable `VITE_GOOGLE_CLIENT_ID` (atau ubah `src/config/googleOAuthConfig.ts`).

---

## License

Proyek **NusaPOS** dirilis di bawah lisensi **Proprietary & Restricted Source-Available** (hak cipta penuh milik **Noor Haqim / NusaPOS / eight studio**, bukan lisensi *open-source*). Lihat file [LICENSE](./LICENSE) untuk ketentuan lengkap.

**Ringkasan Aturan:**
- **Diperbolehkan:**
  - Mengunduh dan menggunakan aplikasi resmi **NusaPOS** (tanpa modifikasi) secara **gratis** untuk operasional internal usaha/outlet Anda sendiri.
  - Membaca kode sumber yang dipublikasikan hanya untuk referensi belajar pribadi.
- **Dilarang Keras (Tanpa Persetujuan Tertulis dari Noor Haqim):**
  - Mengedit, mengubah, memodifikasi, atau membuat karya turunan dari kode sumber, tampilan, maupun file APK NusaPOS.
  - Mendistribusikan ulang atau mengunggah ulang kode sumber maupun file APK (asli maupun modifikasi).
  - Menjual, menjual ulang, menyewakan, mensublisensikan, atau mengomersialkan aplikasi, kode sumber, maupun APK dalam bentuk apa pun. **Hak jual & komersialisasi eksklusif hanya dimiliki oleh Noor Haqim (NusaPOS / eight studio).**
  - Menghapus pemberitahuan hak cipta atau atribusi pemilik asli (**NusaPOS / Noor Haqim / eight studio**).
- **Penafian & Pengecualian:**
  - Aplikasi disediakan **"AS IS"** tanpa garansi atau tanggung jawab hukum atas kerugian/kehilangan data.
  - Kunci API, webhook payment gateway, keystore signing, merek dagang, dan modul komersial/pro terpisah merupakan hak eksklusif pemilik.
