# Product Brief · Wondr In-App Call CS

| Ringkasan | Isi |
| --- | --- |
| Tema | PERBANKAN |
| Produk BNI yang dikembangkan | FITUR IN-APP CALL |
| Jenis ide | Penambahan Fitur pada wondr |
| Role | NASABAH, AGENT, ADMIN |

## Fitur usulan

Penambahan fitur **In-App Call Customer Service** pada aplikasi wondr by BNI yang memungkinkan nasabah menghubungi Customer Service secara langsung melalui panggilan suara di dalam aplikasi tanpa harus menggunakan telepon konvensional.

Fitur ini menyediakan antrean panggilan, distribusi panggilan kepada agent yang tersedia, verifikasi identitas nasabah, serta layanan bantuan seperti pemblokiran kartu dan pelaporan fraud.

Nasabah dapat menggunakan layanan melalui akun yang sudah login maupun melalui guest call bagi nasabah yang mengalami kendala login.

## Masalah dan pengguna

**Masalah:**
- Nasabah membutuhkan akses Customer Service yang lebih praktis tanpa harus keluar dari aplikasi wondr dan tanpa menggunakan pulsa.
- Nasabah yang mengalami kendala login tetap membutuhkan akses bantuan.
- Proses penanganan panggilan membutuhkan sistem antrean dan distribusi agent yang terorganisir.
- Verifikasi identitas diperlukan sebelum agent dapat melakukan tindakan terkait rekening atau kartu nasabah.
- Aktivitas selama panggilan perlu dicatat untuk kebutuhan audit dan pelacakan.

**Pengguna:**
1. **Nasabah:** Menghubungi Customer Service melalui aplikasi wondr, baik dalam kondisi sudah login maupun sebagai tamu.ii
2. **Agent:** Menerima panggilan, melakukan verifikasi identitas, dan membantu menyelesaikan permasalahan nasabah.
3. **Admin:** Mengelola akun staf dan memantau operasional layanan Customer Service.

## Fitur MVP

1. **In-App Voice Call:** Nasabah dapat melakukan panggilan suara langsung melalui aplikasi wondr.
2. **Authenticated Call:** Nasabah yang sudah login dapat melakukan panggilan menggunakan token autentikasi wondr.
3. **Guest Call:** Nasabah yang belum login tetap dapat menghubungi Customer Service melalui guest session.
4. **Call Queue Management:** Mengelola antrean panggilan berdasarkan waktu masuk dan prioritas kebutuhan, seperti pemblokiran kartu dan laporan fraud.
5. **Agent Management:** Mengelola akun agent dan status ketersediaannya (OFFLINE, AVAILABLE, BUSY, AWAY).
6. **Automatic Agent Assignment:** Mendistribusikan panggilan kepada agent yang tersedia berdasarkan waktu idle terlama.
7. **Customer Verification:** Memverifikasi identitas nasabah melalui Core Banking menggunakan tanggal lahir dan nama ibu kandung tanpa menyimpan data verifikasi tersebut di sistem CS.
8. **Card Blocking:** Memungkinkan agent meneruskan permintaan pemblokiran kartu ke Core Banking setelah identitas nasabah terverifikasi.
9. **Call Status Management:** Mengelola status panggilan mulai dari QUEUED, RINGING, ONGOING, hingga status akhir.
10. **Call History & Audit Trail:** Mencatat riwayat panggilan dan aktivitas penting selama proses pelayanan.
11. **Staff Authentication & Authorization:** Menyediakan autentikasi dan pembatasan hak akses berdasarkan role AGENT dan ADMIN.