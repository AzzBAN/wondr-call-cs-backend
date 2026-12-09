-- V5 Nama tamu tidak lagi wajib (db-spec aturan #3)
-- Di wondr tamu cukup menekan satu tombol sesuai alasan panggilan, tanpa formulir nama atau nomor HP.
-- Identitas tamu tetap dibuktikan lewat verifikasi oleh agent, bukan dari guest_name.
-- Tidak menghapus atau mengubah data. Aman diulang: constraint yang sudah tidak ada dilewati.

BEGIN
  EXECUTE IMMEDIATE 'ALTER TABLE call_session DROP CONSTRAINT ck_call_session_guest_name';
EXCEPTION
  WHEN OTHERS THEN
    IF SQLCODE <> -2443 THEN RAISE; END IF; -- constraint tidak ada
END;
/
