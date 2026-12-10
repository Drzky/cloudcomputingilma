import { useEffect, useState, useCallback, useRef } from 'react';
import { CheckCircle2, AlertCircle, X } from 'lucide-react';
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import type {
  ActivityItem,
  AppStateResponse,
  Bucket,
  Folder,
  NavSection,
  StoredFile,
} from './types';
import { auth, firebaseProjectId, googleProvider } from './firebase';
import {
  fetchPublicFirestoreBuckets,
  fetchUserFirestoreState,
  subscribeUserBuckets,
  syncActivityToFirestore,
  syncBucketCreateToFirestore,
  syncBucketDeleteToFirestore,
  syncFileCreateToFirestore,
  syncFileDeleteToFirestore,
  syncFolderCreateToFirestore,
  syncFolderDeleteToFirestore,
  syncLocalStateToFirestore,
  upsertUserProfile,
} from './services/firestoreSync';
import { Sidebar } from './components/Sidebar';
import { Header } from './components/Header';
import { DashboardView } from './components/DashboardView';
import { BucketsView } from './components/BucketsView';
import { FileManagerView } from './components/FileManagerView';
import { SearchView } from './components/SearchView';
import {
  ConfirmDeleteModal,
  CreateBucketModal,
  CreateFolderModal,
  FilePreviewModal,
} from './components/Modals';

interface ToastState {
  type: 'success' | 'error';
  message: string;
}

type DeleteTarget =
  | { kind: 'bucket'; bucket: Bucket }
  | { kind: 'folder'; folder: Folder }
  | { kind: 'file'; file: StoredFile }
  | null;

function mergeById<T extends { id: string }>(primary: T[], secondary: T[]): T[] {
  const map = new Map<string, T>();
  for (const item of primary) {
    map.set(item.id, item);
  }
  for (const item of secondary) {
    if (!map.has(item.id)) {
      map.set(item.id, item);
    }
  }
  return Array.from(map.values());
}

export default function App() {
  const [buckets, setBuckets] = useState<Bucket[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [files, setFiles] = useState<StoredFile[]>([]);
  const [activities, setActivities] = useState<ActivityItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [firebaseSyncing, setFirebaseSyncing] = useState(false);
  const [firestoreError, setFirestoreError] = useState<Error | null>(null);

  const [activeSection, setActiveSection] = useState<NavSection>('dashboard');
  const [selectedBucketId, setSelectedBucketId] = useState<string | null>(null);
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [createBucketOpen, setCreateBucketOpen] = useState(false);
  const [createFolderOpen, setCreateFolderOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget>(null);
  const [previewFile, setPreviewFile] = useState<StoredFile | null>(null);
  const [uploading, setUploading] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);

  const stateRef = useRef({ buckets, folders, files, activities });
  stateRef.current = { buckets, folders, files, activities };

  if (firestoreError) {
    throw firestoreError;
  }

  const showToast = useCallback((type: 'success' | 'error', message: string) => {
    setToast({ type, message });
    setTimeout(() => {
      setToast((prev) => (prev?.message === message ? null : prev));
    }, 3800);
  }, []);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch('/api/state');
      if (!res.ok) throw new Error('Gagal memuat data cloud storage.');
      const data = (await res.json()) as AppStateResponse;

      let mergedBuckets = data.buckets;
      let mergedFolders = data.folders;
      let mergedFiles = data.files;

      try {
        const publicCloud = await fetchPublicFirestoreBuckets();
        mergedBuckets = mergeById(mergedBuckets, publicCloud.buckets);
        mergedFolders = mergeById(mergedFolders, publicCloud.folders);
        mergedFiles = mergeById(mergedFiles, publicCloud.files);
      } catch {
        // Public Firestore read is additive; local Express state remains available
      }

      if (auth.currentUser) {
        try {
          const userCloud = await fetchUserFirestoreState(auth.currentUser);
          mergedBuckets = mergeById(mergedBuckets, userCloud.buckets);
          mergedFolders = mergeById(mergedFolders, userCloud.folders);
          mergedFiles = mergeById(mergedFiles, userCloud.files);
        } catch {
          // Keep state resilient
        }
      }

      setBuckets(mergedBuckets);
      setFolders(mergedFolders);
      setFiles(mergedFiles);
      setActivities(data.activities);
      setSelectedBucketId((prev) =>
        prev && mergedBuckets.some((b) => b.id === prev) ? prev : mergedBuckets[0]?.id ?? null
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Terjadi kesalahan memuat data.');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  // Firebase Auth listener (zero login wall; optional Google sync)
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setFirebaseUser(user);
      setAuthReady(true);
    });
    return () => unsubscribe();
  }, []);

  // Sync and subscribe to user's Firestore buckets once Firebase Auth is ready and connected
  useEffect(() => {
    if (!authReady || !firebaseUser) return;

    let cancelled = false;
    let unsubscribeBuckets: (() => void) | undefined;

    const initFirebaseSync = async () => {
      setFirebaseSyncing(true);
      try {
        await upsertUserProfile(firebaseUser);

        // Wait briefly for initial Express state if still loading
        let seedSource = stateRef.current;
        if (seedSource.buckets.length === 0) {
          const res = await fetch('/api/state').catch(() => null);
          if (res && res.ok) {
            const fresh = (await res.json()) as AppStateResponse;
            seedSource = fresh;
          }
        }

        const seededCount = await syncLocalStateToFirestore(
          firebaseUser,
          seedSource.buckets,
          seedSource.folders,
          seedSource.files,
          seedSource.activities,
          false
        );

        const cloudState = await fetchUserFirestoreState(firebaseUser);
        if (!cancelled) {
          setBuckets((prev) => mergeById(prev, cloudState.buckets));
          setFolders((prev) => mergeById(prev, cloudState.folders));
          setFiles((prev) => mergeById(prev, cloudState.files));

          if (seededCount > 0) {
            showToast('success', `${seededCount} item awal disinkronkan ke Cloud Firestore.`);
          }

          unsubscribeBuckets = subscribeUserBuckets(
            firebaseUser,
            (cloudBuckets) => {
              setBuckets((prev) => mergeById(prev, cloudBuckets));
            },
            (err) => {
              setFirestoreError(err);
            }
          );
        }
      } catch (err) {
        if (!cancelled) {
          showToast(
            'error',
            err instanceof Error ? 'Sinkronisasi Firebase gagal memeriksa aturan akses.' : 'Gagal sinkronisasi Firebase.'
          );
        }
      } finally {
        if (!cancelled) {
          setFirebaseSyncing(false);
        }
      }
    };

    void initFirebaseSync();

    return () => {
      cancelled = true;
      if (unsubscribeBuckets) {
        unsubscribeBuckets();
      }
    };
  }, [authReady, firebaseUser, showToast]);

  const handleConnectFirebase = async () => {
    setFirebaseSyncing(true);
    try {
      const cred = await signInWithPopup(auth, googleProvider);
      showToast('success', `Terhubung ke Firebase sebagai ${cred.user.displayName || cred.user.email}.`);
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code !== 'auth/popup-closed-by-user' && code !== 'auth/cancelled-popup-request') {
        showToast('error', 'Gagal menghubungkan akun Google Firebase.');
      }
      setFirebaseSyncing(false);
    }
  };

  const handleSyncNow = async () => {
    if (!firebaseUser) {
      await handleConnectFirebase();
      return;
    }
    setFirebaseSyncing(true);
    try {
      const current = stateRef.current;
      const synced = await syncLocalStateToFirestore(
        firebaseUser,
        current.buckets,
        current.folders,
        current.files,
        current.activities,
        true
      );
      const cloudState = await fetchUserFirestoreState(firebaseUser);
      setBuckets((prev) => mergeById(prev, cloudState.buckets));
      setFolders((prev) => mergeById(prev, cloudState.folders));
      setFiles((prev) => mergeById(prev, cloudState.files));
      showToast(
        'success',
        synced > 0
          ? `${synced} item baru berhasil disinkronkan ke Firestore.`
          : 'Semua bucket, folder & file sudah sinkron dengan Firestore.'
      );
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Gagal menyinkronkan ke Firestore.');
    } finally {
      setFirebaseSyncing(false);
    }
  };

  const handleDisconnectFirebase = async () => {
    try {
      await signOut(auth);
      showToast('success', 'Sesi Google Firebase diputus. Mode akses publik tetap berjalan.');
    } catch {
      showToast('error', 'Gagal memutus koneksi Firebase.');
    }
  };

  const handleNavigate = (section: NavSection, bucketId?: string | null) => {
    setActiveSection(section);
    if (bucketId !== undefined && bucketId !== null) {
      setSelectedBucketId(bucketId);
      setSelectedFolderId(null);
    }
  };

  const handleOpenBucket = (bucketId: string, folderId: string | null = null) => {
    setSelectedBucketId(bucketId);
    setSelectedFolderId(folderId);
    setActiveSection('files');
  };

  const handleCreateBucket = async (payload: {
    name: string;
    description: string;
    access: 'Publik' | 'Institusi';
  }) => {
    const res = await fetch('/api/buckets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = (await res.json()) as Bucket & { error?: string };
    if (!res.ok) {
      throw new Error(body.error || 'Gagal membuat bucket.');
    }

    if (firebaseUser) {
      try {
        await syncBucketCreateToFirestore(firebaseUser, body);
        await syncActivityToFirestore(firebaseUser, {
          id: `act-${Date.now()}`,
          action: 'create_bucket',
          title: `Bucket ${body.name} dibuat`,
          detail: body.description,
          timestamp: new Date().toISOString(),
        });
      } catch (err) {
        showToast('error', err instanceof Error ? 'Bucket tersimpan lokal, sinkron Firestore tertunda.' : 'Gagal sinkron ke Firestore.');
      }
    }

    await fetchState();
    setSelectedBucketId(body.id);
    showToast('success', `Bucket "${body.name}" berhasil dibuat.`);
  };

  const handleCreateFolder = async (folderName: string) => {
    const targetBucketId = selectedBucketId ?? buckets[0]?.id;
    if (!targetBucketId) throw new Error('Pilih bucket terlebih dahulu.');

    const res = await fetch('/api/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bucketId: targetBucketId,
        parentId: selectedFolderId,
        name: folderName,
      }),
    });
    const body = (await res.json()) as Folder & { error?: string };
    if (!res.ok) {
      throw new Error(body.error || 'Gagal membuat folder.');
    }

    if (firebaseUser) {
      try {
        await syncFolderCreateToFirestore(firebaseUser, body);
        await syncActivityToFirestore(firebaseUser, {
          id: `act-${Date.now()}`,
          action: 'create_folder',
          title: `Folder ${body.name} dibuat`,
          detail: targetBucketId,
          timestamp: new Date().toISOString(),
        });
      } catch {
        showToast('error', 'Folder tersimpan lokal, gagal menyinkronkan ke Firestore.');
      }
    }

    await fetchState();
    showToast('success', `Folder "${body.name}" berhasil ditambahkan.`);
  };

  const handleUploadFiles = async (fileList: FileList, bucketId: string, folderId: string | null) => {
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    setUploading(true);
    let successCount = 0;
    try {
      for (const file of incoming) {
        const res = await fetch('/api/files/upload', {
          method: 'POST',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'X-Bucket-Id': bucketId,
            'X-Folder-Id': folderId ?? 'null',
            'X-File-Name': encodeURIComponent(file.name),
          },
          body: file,
        });
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(errBody.error || `Gagal mengunggah ${file.name}`);
        }
        const createdFile = (await res.json()) as StoredFile;
        if (firebaseUser) {
          try {
            await syncFileCreateToFirestore(firebaseUser, {
              ...createdFile,
              uploadedBy: firebaseUser.displayName || createdFile.uploadedBy,
            });
          } catch {
            // Non-fatal: binary & metadata already saved on Express
          }
        }
        successCount += 1;
      }

      if (firebaseUser && successCount > 0) {
        try {
          await syncActivityToFirestore(firebaseUser, {
            id: `act-${Date.now()}`,
            action: 'upload',
            title: `${successCount} file diunggah`,
            detail: bucketId,
            timestamp: new Date().toISOString(),
          });
        } catch {
          // ignore activity error
        }
      }

      await fetchState();
      showToast('success', `${successCount} file berhasil diunggah ke ${bucketId}.`);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Gagal mengunggah file.');
    } finally {
      setUploading(false);
    }
  };

  const handleDownloadFile = async (file: StoredFile) => {
    try {
      const res = await fetch(`/api/files/${file.id}/content?download=1`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || 'Gagal mengunduh file.');
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Gagal mengunduh file.');
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;

    if (deleteTarget.kind === 'bucket') {
      const targetBucket = deleteTarget.bucket;
      const relatedFolderIds = folders.filter((f) => f.bucketId === targetBucket.id).map((f) => f.id);
      const relatedFileIds = files.filter((f) => f.bucketId === targetBucket.id).map((f) => f.id);

      const res = await fetch(`/api/buckets/${targetBucket.id}`, {
        method: 'DELETE',
      });
      if (!res.ok && res.status !== 404) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Gagal menghapus bucket.');
      }

      if (firebaseUser) {
        try {
          await syncBucketDeleteToFirestore(targetBucket.id, relatedFolderIds, relatedFileIds);
        } catch {
          // ignore if not owned in Firestore
        }
      }

      if (selectedBucketId === targetBucket.id) {
        setSelectedBucketId(null);
        setSelectedFolderId(null);
      }
      await fetchState();
      showToast('success', `Bucket "${targetBucket.name}" telah dihapus.`);
    } else if (deleteTarget.kind === 'folder') {
      const targetFolder = deleteTarget.folder;
      const deletedFolderIds = new Set<string>([targetFolder.id]);
      let added = true;
      while (added) {
        added = false;
        for (const fl of folders) {
          if (fl.parentId && deletedFolderIds.has(fl.parentId) && !deletedFolderIds.has(fl.id)) {
            deletedFolderIds.add(fl.id);
            added = true;
          }
        }
      }
      const deletedFileIds = files
        .filter((f) => f.folderId && deletedFolderIds.has(f.folderId))
        .map((f) => f.id);

      const res = await fetch(`/api/folders/${targetFolder.id}`, {
        method: 'DELETE',
      });
      if (!res.ok && res.status !== 404) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Gagal menghapus folder.');
      }

      if (firebaseUser) {
        try {
          await syncFolderDeleteToFirestore(
            targetFolder.bucketId,
            Array.from(deletedFolderIds),
            deletedFileIds
          );
        } catch {
          // ignore if not owned in Firestore
        }
      }

      if (selectedFolderId === targetFolder.id) {
        setSelectedFolderId(targetFolder.parentId);
      }
      await fetchState();
      showToast('success', `Folder "${targetFolder.name}" telah dihapus.`);
    } else if (deleteTarget.kind === 'file') {
      const targetFile = deleteTarget.file;
      const res = await fetch(`/api/files/${targetFile.id}`, {
        method: 'DELETE',
      });
      if (!res.ok && res.status !== 404) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Gagal menghapus file.');
      }

      if (firebaseUser) {
        try {
          await syncFileDeleteToFirestore(targetFile.bucketId, targetFile.id);
        } catch {
          // ignore if not owned in Firestore
        }
      }

      await fetchState();
      showToast('success', `Dokumen "${targetFile.name}" telah dihapus.`);
    }
  };

  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const activeBucket = buckets.find((b) => b.id === selectedBucketId) ?? buckets[0] ?? null;
  const activeFolder = folders.find((f) => f.id === selectedFolderId) ?? null;

  return (
    <div className="min-h-screen flex bg-gradient-to-br from-[#FCE7F3] via-[#F5E1FF] to-[#FBCFE8] relative overflow-x-clip">
      {/* Dreamy rose-pink & orchid bokeh glows */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed -top-24 right-8 w-[460px] h-[460px] rounded-full bg-[#F472B6]/25 blur-[110px]"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none fixed bottom-0 left-[220px] w-[440px] h-[440px] rounded-full bg-[#C084FC]/25 blur-[120px]"
      />

      <Sidebar
        activeSection={activeSection}
        selectedBucketId={selectedBucketId}
        buckets={buckets}
        files={files}
        totalBytes={totalBytes}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onNavigate={handleNavigate}
        onOpenCreateBucket={() => setCreateBucketOpen(true)}
      />

      <div className="flex-1 flex flex-col min-w-0 relative z-10">
        <Header
          activeSection={activeSection}
          activeBucketName={activeBucket?.name ?? null}
          searchQuery={searchQuery}
          activities={activities}
          totalBuckets={buckets.length}
          totalFiles={files.length}
          totalBytes={totalBytes}
          firebaseUser={firebaseUser}
          firebaseSyncing={firebaseSyncing}
          firebaseProjectId={firebaseProjectId}
          onConnectFirebase={handleConnectFirebase}
          onSyncNow={handleSyncNow}
          onDisconnectFirebase={handleDisconnectFirebase}
          onSearchChange={(q) => {
            setSearchQuery(q);
            if (q.trim() && activeSection !== 'search') {
              setActiveSection('search');
            }
          }}
          onSearchSubmit={() => setActiveSection('search')}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
        />

        <main className="flex-1 px-4 sm:px-6 lg:px-8 py-6 sm:py-8 max-w-[1440px] w-full mx-auto">
          {loading ? (
            <div className="space-y-6">
              <div className="h-80 rounded-3xl silk-card animate-pulse" />
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
                {[0, 1, 2, 3].map((idx) => (
                  <div
                    key={idx}
                    className="h-32 rounded-3xl silk-card animate-pulse"
                  />
                ))}
              </div>
            </div>
          ) : activeSection === 'dashboard' ? (
            <DashboardView
              buckets={buckets}
              folders={folders}
              files={files}
              onOpenBucket={handleOpenBucket}
              onOpenAllBuckets={() => setActiveSection('buckets')}
              onOpenCreateBucket={() => setCreateBucketOpen(true)}
              onPreviewFile={setPreviewFile}
              onDownloadFile={handleDownloadFile}
            />
          ) : activeSection === 'buckets' ? (
            <BucketsView
              buckets={buckets}
              folders={folders}
              files={files}
              onOpenBucket={handleOpenBucket}
              onCreateBucket={() => setCreateBucketOpen(true)}
              onDeleteBucket={(bucket) => setDeleteTarget({ kind: 'bucket', bucket })}
            />
          ) : activeSection === 'files' ? (
            <FileManagerView
              buckets={buckets}
              folders={folders}
              files={files}
              selectedBucketId={selectedBucketId}
              selectedFolderId={selectedFolderId}
              uploading={uploading}
              onSelectBucket={(id) => setSelectedBucketId(id)}
              onSelectFolder={(id) => setSelectedFolderId(id)}
              onOpenCreateFolder={() => setCreateFolderOpen(true)}
              onDeleteBucket={(bucket) => setDeleteTarget({ kind: 'bucket', bucket })}
              onDeleteFolder={(folder) => setDeleteTarget({ kind: 'folder', folder })}
              onUploadFiles={handleUploadFiles}
              onPreviewFile={setPreviewFile}
              onDownloadFile={handleDownloadFile}
              onDeleteFile={(file) => setDeleteTarget({ kind: 'file', file })}
            />
          ) : (
            <SearchView
              query={searchQuery}
              buckets={buckets}
              folders={folders}
              files={files}
              onQueryChange={setSearchQuery}
              onPreviewFile={setPreviewFile}
              onDownloadFile={handleDownloadFile}
              onNavigateToFolder={(bucketId, folderId) => handleOpenBucket(bucketId, folderId)}
            />
          )}
        </main>
      </div>

      {/* Action Modals */}
      <CreateBucketModal
        open={createBucketOpen}
        onClose={() => setCreateBucketOpen(false)}
        onSubmit={handleCreateBucket}
      />

      <CreateFolderModal
        open={createFolderOpen}
        bucketName={activeBucket?.name ?? ''}
        parentFolderName={activeFolder?.name ?? null}
        onClose={() => setCreateFolderOpen(false)}
        onSubmit={handleCreateFolder}
      />

      <ConfirmDeleteModal
        open={deleteTarget !== null}
        title={
          deleteTarget?.kind === 'bucket'
            ? `Hapus Bucket "${deleteTarget.bucket.name}"?`
            : deleteTarget?.kind === 'folder'
            ? `Hapus Folder "${deleteTarget.folder.name}"?`
            : deleteTarget?.kind === 'file'
            ? `Hapus File "${deleteTarget.file.name}"?`
            : ''
        }
        description={
          deleteTarget?.kind === 'bucket'
            ? 'Semua folder dan dokumen di dalam bucket ini akan ikut terhapus secara permanen.'
            : deleteTarget?.kind === 'folder'
            ? 'Semua subfolder dan file di dalam folder ini akan dihapus.'
            : 'Dokumen yang dihapus tidak dapat dipulihkan kembali.'
        }
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleConfirmDelete}
      />

      <FilePreviewModal
        file={previewFile}
        folderName={
          previewFile
            ? folders.find((f) => f.id === previewFile.folderId)?.name ?? 'Root'
            : 'Root'
        }
        onDownloadFile={handleDownloadFile}
        onClose={() => setPreviewFile(null)}
      />

      {/* Floating Toast Notification */}
      {toast && (
        <div
          role="status"
          className={`fixed bottom-5 right-5 z-50 flex items-center gap-3 px-4 py-3 rounded-2xl shadow-[0_14px_34px_rgba(219,39,119,0.22)] border text-xs font-semibold transition-all ${
            toast.type === 'success'
              ? 'bg-[#FDF2F8] border-[#F472B6]/45 text-[#831843]'
              : 'bg-[#FCE7F3] border-[#EC4899] text-[#9D174D]'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-[#DB2777] shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-[#BE185D] shrink-0" />
          )}
          <span>{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="p-1 rounded-lg hover:bg-[#FBCFE8] text-[#9D174D] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
