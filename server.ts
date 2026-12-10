import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { createServer as createViteServer } from 'vite';
import type {
  ActivityItem,
  AppStateResponse,
  Bucket,
  FileFormat,
  Folder,
  StoredFile,
} from './src/types.ts';

const PORT = 3000;
const STORAGE_ROOT = path.resolve(process.cwd(), 'storage');
const FILES_DIR = path.join(STORAGE_ROOT, 'files');
const DB_PATH = path.join(STORAGE_ROOT, 'metadata.json');

function ensureStorageDirs() {
  if (!fs.existsSync(STORAGE_ROOT)) fs.mkdirSync(STORAGE_ROOT, { recursive: true });
  if (!fs.existsSync(FILES_DIR)) fs.mkdirSync(FILES_DIR, { recursive: true });
}

function resolveSafeFilePath(diskName: string): string | null {
  const safeName = path.basename(diskName);
  const resolved = path.resolve(FILES_DIR, safeName);
  if (!resolved.startsWith(FILES_DIR + path.sep)) return null;
  return resolved;
}

function detectFormat(fileName: string, mimeType: string): FileFormat {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.pdf' || mimeType.includes('pdf')) return 'PDF';
  if (ext === '.docx' || ext === '.doc' || mimeType.includes('wordprocessingml')) return 'DOCX';
  if (ext === '.xlsx' || ext === '.xls' || ext === '.csv' || mimeType.includes('spreadsheetml')) return 'XLSX';
  if (ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp' || mimeType.startsWith('image/')) return 'JPG';
  return 'OTHER';
}

function createMinimalValidPdf(title: string, subtitle: string, lines: string[]): Buffer {
  const escapePdf = (text: string) =>
    text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  const textOps = [
    'BT',
    '/F1 18 Tf',
    '56 760 Td',
    `(${escapePdf(title)}) Tj`,
    '/F1 11 Tf',
    '0 -24 Td',
    `(${escapePdf(subtitle)}) Tj`,
    '0 -18 Td',
    '(------------------------------------------------------------------------) Tj',
    ...lines.flatMap((line) => ['0 -20 Td', `(${escapePdf(line)}) Tj`]),
    'ET',
  ].join('\n');

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(textOps, 'utf8')} >>\nstream\n${textOps}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function createSampleOfficeDoc(title: string, format: 'DOCX' | 'XLSX', rows: string[]): Buffer {
  const header =
    format === 'XLSX'
      ? `CLOUD BUCKET STORAGE - SPREADSHEET EXPORT\nJudul: ${title}\nDibuat: 2026-12-10\n\n`
      : `CLOUD BUCKET STORAGE - DOKUMEN AKADEMIK\nJudul: ${title}\nInstitusi: Program Studi Sistem Informasi\n\n`;
  return Buffer.from(header + rows.join('\n'), 'utf8');
}

function seedInitialData(): AppStateResponse {
  ensureStorageDirs();

  const now = new Date('2026-12-10T08:30:00.000Z');
  const isoOffset = (minutesAgo: number) =>
    new Date(now.getTime() - minutesAgo * 60_000).toISOString();

  const buckets: Bucket[] = [
    {
      id: 'bucket-akademik',
      name: 'bucket-akademik',
      description: 'Penyimpanan data mahasiswa, nilai, KRS, dan transkrip akademik',
      region: 'ap-southeast-1 (Jakarta)',
      access: 'Publik',
      createdAt: isoOffset(4320),
    },
    {
      id: 'bucket-dosen',
      name: 'bucket-dosen',
      description: 'Penyimpanan data dosen, RPS, dan materi pengajaran',
      region: 'ap-southeast-1 (Jakarta)',
      access: 'Publik',
      createdAt: isoOffset(4200),
    },
    {
      id: 'bucket-materi',
      name: 'bucket-materi',
      description: 'Penyimpanan materi perkuliahan dan modul praktikum',
      region: 'ap-southeast-1 (Jakarta)',
      access: 'Publik',
      createdAt: isoOffset(4100),
    },
    {
      id: 'bucket-administrasi',
      name: 'bucket-administrasi',
      description: 'Dokumen administrasi fakultas, SK, dan jadwal perkuliahan',
      region: 'ap-southeast-1 (Jakarta)',
      access: 'Publik',
      createdAt: isoOffset(3900),
    },
    {
      id: 'bucket-arsip',
      name: 'bucket-arsip',
      description: 'Penyimpanan arsip akademik tahunan dan laporan akreditasi',
      region: 'ap-southeast-1 (Jakarta)',
      access: 'Publik',
      createdAt: isoOffset(3600),
    },
  ];

  const folders: Folder[] = [
    { id: 'fld-aka-1', bucketId: 'bucket-akademik', parentId: null, name: 'Data_Mahasiswa', createdAt: isoOffset(3500) },
    { id: 'fld-aka-2', bucketId: 'bucket-akademik', parentId: null, name: 'Data_Nilai', createdAt: isoOffset(3490) },
    { id: 'fld-aka-3', bucketId: 'bucket-akademik', parentId: null, name: 'Kartu_Rencana_Studi', createdAt: isoOffset(3480) },
    { id: 'fld-aka-4', bucketId: 'bucket-akademik', parentId: null, name: 'Transkrip_Nilai', createdAt: isoOffset(3470) },

    { id: 'fld-dos-1', bucketId: 'bucket-dosen', parentId: null, name: 'Data_Dosen', createdAt: isoOffset(3400) },
    { id: 'fld-dos-2', bucketId: 'bucket-dosen', parentId: null, name: 'RPS', createdAt: isoOffset(3390) },
    { id: 'fld-dos-3', bucketId: 'bucket-dosen', parentId: null, name: 'Materi_Pengajaran', createdAt: isoOffset(3380) },

    { id: 'fld-mat-1', bucketId: 'bucket-materi', parentId: null, name: 'Pertemuan_01_07', createdAt: isoOffset(3300) },
    { id: 'fld-mat-2', bucketId: 'bucket-materi', parentId: null, name: 'Pertemuan_08_14', createdAt: isoOffset(3290) },
    { id: 'fld-mat-3', bucketId: 'bucket-materi', parentId: null, name: 'Modul_Praktikum', createdAt: isoOffset(3280) },

    { id: 'fld-adm-1', bucketId: 'bucket-administrasi', parentId: null, name: 'Surat_Keputusan', createdAt: isoOffset(3200) },
    { id: 'fld-adm-2', bucketId: 'bucket-administrasi', parentId: null, name: 'Jadwal_Kuliah', createdAt: isoOffset(3190) },
    { id: 'fld-adm-3', bucketId: 'bucket-administrasi', parentId: null, name: 'Berita_Acara', createdAt: isoOffset(3180) },

    { id: 'fld-ars-1', bucketId: 'bucket-arsip', parentId: null, name: 'Arsip_2025', createdAt: isoOffset(3100) },
    { id: 'fld-ars-2', bucketId: 'bucket-arsip', parentId: null, name: 'Arsip_2026', createdAt: isoOffset(3090) },
    { id: 'fld-ars-3', bucketId: 'bucket-arsip', parentId: null, name: 'Laporan_Akademik', createdAt: isoOffset(3080) },
  ];

  const writeSampleFile = (
    id: string,
    bucketId: string,
    folderId: string,
    name: string,
    mimeType: string,
    buffer: Buffer,
    minutesAgo: number,
    uploadedBy: string
  ): StoredFile => {
    const diskName = `${id}_${name}`;
    fs.writeFileSync(path.join(FILES_DIR, diskName), buffer);
    return {
      id,
      bucketId,
      folderId,
      name,
      format: detectFormat(name, mimeType),
      mimeType,
      size: buffer.length,
      uploadedAt: isoOffset(minutesAgo),
      uploadedBy,
      diskName,
    };
  };

  const campusImgPath = path.resolve(process.cwd(), 'src/assets/images/sample_academic_campus_1796896148387.jpg');
  const labImgPath = path.resolve(process.cwd(), 'src/assets/images/sample_cloud_lab_1796896149154.jpg');
  const campusBuffer = fs.existsSync(campusImgPath)
    ? fs.readFileSync(campusImgPath)
    : Buffer.from('Sample Campus Image', 'utf8');
  const labBuffer = fs.existsSync(labImgPath)
    ? fs.readFileSync(labImgPath)
    : Buffer.from('Sample Lab Image', 'utf8');

  const files: StoredFile[] = [
    writeSampleFile(
      'fil-aka-1',
      'bucket-akademik',
      'fld-aka-1',
      'Daftar_Mahasiswa_SI_Semester5.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      createSampleOfficeDoc('Daftar Mahasiswa Sistem Informasi Semester 5', 'XLSX', [
        'NIM | Nama Mahasiswa | Kelas | Status',
        '221011400101 | Nadya Putri Ramadhani | 05SIFE001 | Aktif',
        '221011400102 | Muhammad Rizky Pratama | 05SIFE001 | Aktif',
        '221011400103 | Siti Aisyah Nurhaliza | 05SIFE002 | Aktif',
      ]),
      1200,
      'Admin Akademik'
    ),
    writeSampleFile(
      'fil-aka-2',
      'bucket-akademik',
      'fld-aka-2',
      'Rekap_Nilai_Cloud_Computing_2026.pdf',
      'application/pdf',
      createMinimalValidPdf(
        'Rekap Nilai Mata Kuliah Cloud Computing',
        'Program Studi Sistem Informasi S-1 | Semester Gasal 2026/2027',
        [
          'Kode MK: SI0504 - Cloud Computing (3 SKS)',
          'Dosen Pengampu: Subarkah Abdullah, S.Kom., M.Kom.',
          'Rata-rata Nilai Kelas: 86.4 (Grade A-)',
          'Total Mahasiswa Lulus: 42 dari 42 Mahasiswa',
        ]
      ),
      980,
      'Admin Akademik'
    ),
    writeSampleFile(
      'fil-aka-3',
      'bucket-akademik',
      'fld-aka-3',
      'KRS_Mahasiswa_Reguler_CK.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      createSampleOfficeDoc('Kartu Rencana Studi Reguler CK/CS', 'DOCX', [
        'Daftar Mata Kuliah Semester 5:',
        '1. Cloud Computing (3 SKS)',
        '2. Arsitektur Enterprise (3 SKS)',
        '3. Keamanan Sistem Informasi (3 SKS)',
      ]),
      840,
      'Bagian Akademik'
    ),
    writeSampleFile(
      'fil-aka-4',
      'bucket-akademik',
      'fld-aka-4',
      'Transkrip_Nilai_Contoh_2026.pdf',
      'application/pdf',
      createMinimalValidPdf(
        'Transkrip Nilai Akademik Mahasiswa',
        'Fakultas Ilmu Komputer - Program Studi Sistem Informasi',
        [
          'Indeks Prestasi Kumulatif (IPK): 3.84',
          'Total SKS Ditempuh: 112 SKS',
          'Status Validasi: Terverifikasi Pusat Data Cloud',
        ]
      ),
      720,
      'Bagian Akademik'
    ),
    writeSampleFile(
      'fil-aka-5',
      'bucket-akademik',
      'fld-aka-1',
      'Foto_Gedung_Kampus_Utama.jpg',
      'image/jpeg',
      campusBuffer,
      650,
      'Humas Kampus'
    ),
    writeSampleFile(
      'fil-dos-1',
      'bucket-dosen',
      'fld-dos-1',
      'Biodata_Dosen_Sistem_Informasi.pdf',
      'application/pdf',
      createMinimalValidPdf(
        'Direktori Dosen Program Studi Sistem Informasi',
        'Fakultas Ilmu Komputer | Tahun Akademik 2026/2027',
        [
          'Koordinator Bidang Cloud Computing: Subarkah Abdullah, S.Kom., M.Kom.',
          'Tim Pendidikan & Penelaah: Gusmayeni, S.Kom., M.Kom.',
          'Koordinator Pelaksana Ujian: Meta Susanti, S.Kom., M.Kom.',
        ]
      ),
      600,
      'Sekretariat Prodi'
    ),
    writeSampleFile(
      'fil-dos-2',
      'bucket-dosen',
      'fld-dos-2',
      'RPS_Cloud_Computing_SI_2026.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      createSampleOfficeDoc('Rencana Pembelajaran Semester (RPS) Cloud Computing', 'DOCX', [
        'CPMK 1: Memahami konsep virtualisasi dan infrastruktur cloud.',
        'CPMK 2: Membangun layanan Cloud Bucket Storage yang aman dan terukur.',
        'CPMK 3: Mengimplementasikan deployment aplikasi berbasis web cloud.',
      ]),
      540,
      'Subarkah Abdullah'
    ),
    writeSampleFile(
      'fil-dos-3',
      'bucket-dosen',
      'fld-dos-3',
      'Jadwal_Mengajar_Semester_Gasal.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      createSampleOfficeDoc('Jadwal Mengajar Dosen Semester Gasal', 'XLSX', [
        'Hari | Jam | Ruang | Mata Kuliah',
        'Senin | 08:00 - 10:30 | Lab Cloud A | Cloud Computing',
        'Rabu | 13:00 - 15:30 | R.402 | Manajemen Infrastruktur TI',
      ]),
      480,
      'Sekretariat Prodi'
    ),
    writeSampleFile(
      'fil-mat-1',
      'bucket-materi',
      'fld-mat-1',
      'Modul_01_Arsitektur_Cloud_Storage.pdf',
      'application/pdf',
      createMinimalValidPdf(
        'Modul 01: Arsitektur Cloud & Object Bucket Storage',
        'Materi Perkuliahan Pertemuan 1 - 7',
        [
          'Topik: Object Storage vs Block Storage vs File System',
          'Konsep Bucket, Key Prefix (Folder), Metadata, dan Public Access Control',
          'Studi Kasus: Digitalisasi Penyimpanan Dokumen Akademik Institusi',
        ]
      ),
      420,
      'Tim Pengajar Cloud'
    ),
    writeSampleFile(
      'fil-mat-2',
      'bucket-materi',
      'fld-mat-3',
      'Panduan_Praktikum_Bucket_Storage.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      createSampleOfficeDoc('Panduan Praktikum Cloud Bucket Storage', 'DOCX', [
        'Langkah 1: Buat 5 bucket akademik sesuai kebutuhan unit kerja.',
        'Langkah 2: Buat struktur folder terorganisir di dalam masing-masing bucket.',
        'Langkah 3: Unggah dokumen PDF, DOCX, XLSX, dan JPG menggunakan Drag & Drop.',
      ]),
      360,
      'Asisten Lab Cloud'
    ),
    writeSampleFile(
      'fil-mat-3',
      'bucket-materi',
      'fld-mat-2',
      'Tabel_Perbandingan_Cloud_Provider.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      createSampleOfficeDoc('Perbandingan Layanan Cloud Object Storage', 'XLSX', [
        'Provider | Layanan | Region Tersedia | Akses Publik',
        'Amazon Web Services | Amazon S3 | ap-southeast-1 | Ya',
        'Google Cloud | Cloud Storage | asia-southeast2 | Ya',
        'Cloudflare | R2 Storage | Global Edge | Ya',
      ]),
      300,
      'Tim Pengajar Cloud'
    ),
    writeSampleFile(
      'fil-mat-4',
      'bucket-materi',
      'fld-mat-3',
      'Foto_Lab_Cloud_Computing.jpg',
      'image/jpeg',
      labBuffer,
      240,
      'Kepala Lab Ilkom'
    ),
    writeSampleFile(
      'fil-adm-1',
      'bucket-administrasi',
      'fld-adm-1',
      'SK_Kalender_Akademik_2026_2027.pdf',
      'application/pdf',
      createMinimalValidPdf(
        'Surat Keputusan Kalender Akademik 2026/2027',
        'Fakultas Ilmu Komputer - Program Studi Sistem Informasi',
        [
          'Nomor SK: 118/SK-FIK/XI/2026',
          'Periode Perkuliahan Gasal: September 2026 - Januari 2027',
          'Pelaksanaan Ujian Akhir Semester: Sesuai Jadwal Perkuliahan',
        ]
      ),
      190,
      'Tata Usaha Fakultas'
    ),
    writeSampleFile(
      'fil-adm-2',
      'bucket-administrasi',
      'fld-adm-2',
      'Jadwal_Perkuliahan_Fakultas_Ilkom.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      createSampleOfficeDoc('Jadwal Perkuliahan Semester Gasal 2026/2027', 'XLSX', [
        'Kelas | Mata Kuliah | Dosen | Hari',
        '05SIFE001 | Cloud Computing | Subarkah Abdullah | Senin',
        '05SIFE002 | Cloud Computing | Subarkah Abdullah | Selasa',
      ]),
      140,
      'Tata Usaha Fakultas'
    ),
    writeSampleFile(
      'fil-adm-3',
      'bucket-administrasi',
      'fld-adm-3',
      'Berita_Acara_Ujian_Akhir_Semester.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      createSampleOfficeDoc('Berita Acara Pelaksanaan UAS Cloud Computing', 'DOCX', [
        'Jenis Ujian: Praktik Proyek Infrastruktur Cloud Bucket Storage',
        'Status Pelaksanaan: Lancar dan Terdokumentasi di Sistem Cloud',
      ]),
      95,
      'Panitia Ujian'
    ),
    writeSampleFile(
      'fil-ars-1',
      'bucket-arsip',
      'fld-ars-1',
      'Laporan_Evaluasi_Pembelajaran_2025.pdf',
      'application/pdf',
      createMinimalValidPdf(
        'Laporan Evaluasi Pembelajaran Tahunan 2025',
        'Unit Penjaminan Mutu Program Studi Sistem Informasi',
        [
          'Tingkat Kepuasan Mahasiswa: 94.2%',
          'Implementasi Digitalisasi Arsip: 100% Terpusat di Cloud Bucket',
          'Rekomendasi: Peningkatan kapasitas arsip dokumen multimedia',
        ]
      ),
      65,
      'Arsiparis Utama'
    ),
    writeSampleFile(
      'fil-ars-2',
      'bucket-arsip',
      'fld-ars-2',
      'Rekap_Kelulusan_Mahasiswa_2026.xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      createSampleOfficeDoc('Rekapitulasi Kelulusan Mahasiswa 2026', 'XLSX', [
        'Tahun | Total Lulusan | Rata-rata IPK | Masa Studi',
        '2025 | 312 | 3.58 | 4.0 Tahun',
        '2026 | 348 | 3.64 | 3.9 Tahun',
      ]),
      40,
      'Arsiparis Utama'
    ),
    writeSampleFile(
      'fil-ars-3',
      'bucket-arsip',
      'fld-ars-3',
      'Dokumen_Akreditasi_Prodi_SI.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      createSampleOfficeDoc('Ringkasan Borang Akreditasi Program Studi', 'DOCX', [
        'Standar 6: Sistem Informasi dan Infrastruktur Cloud Akademik',
        'Seluruh bukti dokumen tersimpan rapi dalam bucket-arsip.',
      ]),
      18,
      'Tim Akreditasi'
    ),
  ];

  const activities: ActivityItem[] = [
    {
      id: 'act-1',
      action: 'upload',
      title: 'Dokumen_Akreditasi_Prodi_SI.docx diunggah',
      detail: 'bucket-arsip / Laporan_Akademik',
      timestamp: isoOffset(18),
    },
    {
      id: 'act-2',
      action: 'upload',
      title: 'Rekap_Kelulusan_Mahasiswa_2026.xlsx diunggah',
      detail: 'bucket-arsip / Arsip_2026',
      timestamp: isoOffset(40),
    },
    {
      id: 'act-3',
      action: 'upload',
      title: 'Berita_Acara_Ujian_Akhir_Semester.docx diunggah',
      detail: 'bucket-administrasi / Berita_Acara',
      timestamp: isoOffset(95),
    },
    {
      id: 'act-4',
      action: 'upload',
      title: 'Foto_Lab_Cloud_Computing.jpg diunggah',
      detail: 'bucket-materi / Modul_Praktikum',
      timestamp: isoOffset(240),
    },
  ];

  const state: AppStateResponse = { buckets, folders, files, activities };
  fs.writeFileSync(DB_PATH, JSON.stringify(state, null, 2), 'utf8');
  return state;
}

function loadState(): AppStateResponse {
  ensureStorageDirs();
  if (!fs.existsSync(DB_PATH)) {
    return seedInitialData();
  }
  try {
    return JSON.parse(fs.readFileSync(DB_PATH, 'utf8')) as AppStateResponse;
  } catch {
    return seedInitialData();
  }
}

function saveState(state: AppStateResponse) {
  ensureStorageDirs();
  fs.writeFileSync(DB_PATH, JSON.stringify(state, null, 2), 'utf8');
}

function addActivity(
  state: AppStateResponse,
  action: ActivityItem['action'],
  title: string,
  detail: string
) {
  state.activities.unshift({
    id: `act-${crypto.randomUUID().slice(0, 8)}`,
    action,
    title,
    detail,
    timestamp: new Date().toISOString(),
  });
  if (state.activities.length > 30) {
    state.activities = state.activities.slice(0, 30);
  }
}

async function startServer() {
  const app = express();
  loadState();

  app.use('/api/buckets', express.json());
  app.use('/api/folders', express.json());

  app.get('/api/state', (_req, res) => {
    const state = loadState();
    res.json(state);
  });

  app.post('/api/buckets', (req, res) => {
    const rawName = String(req.body?.name ?? '').trim().toLowerCase();
    const description = String(req.body?.description ?? '').trim();
    const access = req.body?.access === 'Institusi' ? 'Institusi' : 'Publik';

    const cleanName = rawName.replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    if (!cleanName || cleanName.length < 3) {
      res.status(400).json({ error: 'Nama bucket minimal 3 karakter (huruf kecil, angka, atau tanda hubung).' });
      return;
    }

    const state = loadState();
    if (state.buckets.some((b) => b.name.toLowerCase() === cleanName)) {
      res.status(409).json({ error: `Bucket "${cleanName}" sudah tersedia.` });
      return;
    }

    const newBucket: Bucket = {
      id: cleanName,
      name: cleanName,
      description: description || 'Penyimpanan dokumen cloud institusi',
      region: 'ap-southeast-1 (Jakarta)',
      access,
      createdAt: new Date().toISOString(),
    };

    state.buckets.push(newBucket);
    addActivity(state, 'create_bucket', `Bucket ${cleanName} dibuat`, newBucket.description);
    saveState(state);
    res.status(201).json(newBucket);
  });

  app.delete('/api/buckets/:id', (req, res) => {
    const { id } = req.params;
    const state = loadState();
    const bucket = state.buckets.find((b) => b.id === id);
    if (!bucket) {
      res.status(404).json({ error: 'Bucket tidak ditemukan.' });
      return;
    }

    const removedFiles = state.files.filter((f) => f.bucketId === id);
    for (const file of removedFiles) {
      const diskPath = resolveSafeFilePath(file.diskName);
      if (diskPath && fs.existsSync(diskPath)) {
        try {
          fs.unlinkSync(diskPath);
        } catch {
          // ignore
        }
      }
    }

    state.buckets = state.buckets.filter((b) => b.id !== id);
    state.folders = state.folders.filter((f) => f.bucketId !== id);
    state.files = state.files.filter((f) => f.bucketId !== id);
    addActivity(state, 'delete_bucket', `Bucket ${bucket.name} dihapus`, `${removedFiles.length} dokumen dibersihkan`);
    saveState(state);
    res.json({ deletedId: id });
  });

  app.post('/api/folders', (req, res) => {
    const bucketId = String(req.body?.bucketId ?? '').trim();
    const parentId = req.body?.parentId ? String(req.body.parentId) : null;
    const rawName = String(req.body?.name ?? '').trim();
    const cleanName = rawName.replace(/[<>:"/\\|?*]/g, '_').replace(/\s+/g, '_');

    if (!cleanName) {
      res.status(400).json({ error: 'Nama folder tidak boleh kosong.' });
      return;
    }

    const state = loadState();
    const bucket = state.buckets.find((b) => b.id === bucketId);
    if (!bucket) {
      res.status(404).json({ error: 'Bucket tujuan tidak ditemukan.' });
      return;
    }

    const duplicate = state.folders.some(
      (f) => f.bucketId === bucketId && f.parentId === parentId && f.name.toLowerCase() === cleanName.toLowerCase()
    );
    if (duplicate) {
      res.status(409).json({ error: `Folder "${cleanName}" sudah ada di lokasi ini.` });
      return;
    }

    const newFolder: Folder = {
      id: `fld-${crypto.randomUUID().slice(0, 8)}`,
      bucketId,
      parentId,
      name: cleanName,
      createdAt: new Date().toISOString(),
    };

    state.folders.push(newFolder);
    addActivity(state, 'create_folder', `Folder ${cleanName} dibuat`, bucket.name);
    saveState(state);
    res.status(201).json(newFolder);
  });

  app.delete('/api/folders/:id', (req, res) => {
    const { id } = req.params;
    const state = loadState();
    const target = state.folders.find((f) => f.id === id);
    if (!target) {
      res.status(404).json({ error: 'Folder tidak ditemukan.' });
      return;
    }

    const toDeleteIds = new Set<string>([id]);
    let added = true;
    while (added) {
      added = false;
      for (const f of state.folders) {
        if (f.parentId && toDeleteIds.has(f.parentId) && !toDeleteIds.has(f.id)) {
          toDeleteIds.add(f.id);
          added = true;
        }
      }
    }

    const removedFiles = state.files.filter((f) => f.folderId && toDeleteIds.has(f.folderId));
    for (const file of removedFiles) {
      const diskPath = resolveSafeFilePath(file.diskName);
      if (diskPath && fs.existsSync(diskPath)) {
        try {
          fs.unlinkSync(diskPath);
        } catch {
          // ignore
        }
      }
    }

    state.folders = state.folders.filter((f) => !toDeleteIds.has(f.id));
    state.files = state.files.filter((f) => !f.folderId || !toDeleteIds.has(f.folderId));
    addActivity(state, 'delete_file', `Folder ${target.name} dihapus`, `${removedFiles.length} dokumen dihapus`);
    saveState(state);
    res.json({ deletedFolderIds: Array.from(toDeleteIds) });
  });

  app.post('/api/files/upload', express.raw({ type: '*/*', limit: '50mb' }), (req, res) => {
    const bucketId = String(req.header('x-bucket-id') ?? '').trim();
    const folderIdRaw = String(req.header('x-folder-id') ?? '').trim();
    const folderId = folderIdRaw && folderIdRaw !== 'null' ? folderIdRaw : null;
    const rawFileName = String(req.header('x-file-name') ?? '').trim();
    const fileName = path.basename(decodeURIComponent(rawFileName || 'dokumen_tanpa_nama'));
    const mimeType = String(req.header('content-type') ?? 'application/octet-stream');

    const state = loadState();
    const bucket = state.buckets.find((b) => b.id === bucketId);
    if (!bucket) {
      res.status(404).json({ error: 'Bucket tujuan tidak ditemukan.' });
      return;
    }

    if (folderId && !state.folders.some((f) => f.id === folderId && f.bucketId === bucketId)) {
      res.status(404).json({ error: 'Folder tujuan tidak valid.' });
      return;
    }

    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    const id = `fil-${crypto.randomUUID().slice(0, 8)}`;
    const safeDiskFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const diskName = `${id}_${safeDiskFileName}`;
    const diskPath = resolveSafeFilePath(diskName);

    if (!diskPath) {
      res.status(400).json({ error: 'Nama file tidak valid.' });
      return;
    }

    ensureStorageDirs();
    fs.writeFileSync(diskPath, buffer);

    const newFile: StoredFile = {
      id,
      bucketId,
      folderId,
      name: fileName,
      format: detectFormat(fileName, mimeType),
      mimeType,
      size: buffer.length,
      uploadedAt: new Date().toISOString(),
      uploadedBy: 'Pengguna Publik',
      diskName,
    };

    state.files.unshift(newFile);
    const folderName = folderId ? state.folders.find((f) => f.id === folderId)?.name : 'Root';
    addActivity(state, 'upload', `${fileName} diunggah`, `${bucket.name} / ${folderName}`);
    saveState(state);

    res.status(201).json(newFile);
  });

  app.get('/api/files/:id/content', (req, res) => {
    const { id } = req.params;
    const download = req.query.download === '1';
    const state = loadState();
    const file = state.files.find((f) => f.id === id);

    if (!file) {
      res.status(404).json({ error: 'File tidak ditemukan.' });
      return;
    }

    const diskPath = resolveSafeFilePath(file.diskName);
    if (!diskPath || !fs.existsSync(diskPath)) {
      res.status(404).json({ error: 'Berkas fisik tidak ditemukan di penyimpanan.' });
      return;
    }

    const rawMime = (file.mimeType || 'application/octet-stream').toLowerCase();
    const safeMime =
      !download && (rawMime.includes('html') || rawMime.includes('svg') || rawMime.includes('javascript'))
        ? 'text/plain; charset=utf-8'
        : file.mimeType || 'application/octet-stream';

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', safeMime);
    const disposition = download ? 'attachment' : 'inline';
    res.setHeader('Content-Disposition', `${disposition}; filename="${encodeURIComponent(file.name)}"`);
    fs.createReadStream(diskPath).pipe(res);
  });

  app.delete('/api/files/:id', (req, res) => {
    const { id } = req.params;
    const state = loadState();
    const file = state.files.find((f) => f.id === id);
    if (!file) {
      res.status(404).json({ error: 'File tidak ditemukan.' });
      return;
    }

    const diskPath = resolveSafeFilePath(file.diskName);
    if (diskPath && fs.existsSync(diskPath)) {
      try {
        fs.unlinkSync(diskPath);
      } catch {
        // ignore
      }
    }

    state.files = state.files.filter((f) => f.id !== id);
    addActivity(state, 'delete_file', `${file.name} dihapus`, file.bucketId);
    saveState(state);
    res.json({ deletedId: id });
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Cloud Bucket Storage server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
