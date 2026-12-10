import {
  collection,
  deleteDoc,
  doc,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { db, handleFirestoreError, OperationType } from '../firebase';
import type { ActivityItem, Bucket, Folder, StoredFile } from '../types';

function clampStr(val: string, maxLen: number): string {
  const trimmed = val.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function normalizeId(val: string, maxLen = 128): string {
  const cleaned = val.replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned.slice(0, maxLen) || 'item_id';
}

function normalizeBucketId(val: string): string {
  const cleaned = val
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return (cleaned.length >= 3 ? cleaned : `bucket-${cleaned}`).slice(0, 64);
}

function toIsoString(value: unknown): string {
  if (value instanceof Timestamp) {
    return value.toDate().toISOString();
  }
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return new Date().toISOString();
}

function mapDocToBucket(id: string, data: Record<string, unknown>): Bucket {
  return {
    id: String(data.id || id),
    name: String(data.name || id),
    description: String(data.description || ''),
    region: String(data.region || 'ap-southeast-1 (Jakarta)'),
    access: data.access === 'Institusi' ? 'Institusi' : 'Publik',
    createdAt: toIsoString(data.createdAt),
  };
}

export async function upsertUserProfile(user: User): Promise<void> {
  const path = `users/${user.uid}`;
  try {
    const ref = doc(db, 'users', user.uid);
    const snap = await getDoc(ref);
    const displayName = clampStr(
      user.displayName || user.email?.split('@')[0] || 'Pengguna Cloud',
      120
    );
    const photoURL = user.photoURL ? clampStr(user.photoURL, 500) : '';

    if (!snap.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        displayName,
        ...(photoURL ? { photoURL } : {}),
        role: 'member',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        displayName,
        ...(photoURL ? { photoURL } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

function sortFoldersTopologically(folders: Folder[]): Folder[][] {
  const remaining = [...folders];
  const levels: Folder[][] = [];
  const placedIds = new Set<string>();

  // Safety bound against cycles
  for (let depth = 0; depth < 12 && remaining.length > 0; depth += 1) {
    const currentLevel: Folder[] = [];
    const nextRemaining: Folder[] = [];
    for (const fl of remaining) {
      if (!fl.parentId || placedIds.has(fl.parentId)) {
        currentLevel.push(fl);
      } else {
        nextRemaining.push(fl);
      }
    }
    if (currentLevel.length === 0) {
      // Any orphan folders fall back to root-level parentId = null
      levels.push(nextRemaining.map((fl) => ({ ...fl, parentId: null })));
      break;
    }
    for (const fl of currentLevel) {
      placedIds.add(fl.id);
    }
    levels.push(currentLevel);
    remaining.splice(0, remaining.length, ...nextRemaining);
  }

  return levels;
}

export async function syncLocalStateToFirestore(
  user: User,
  buckets: Bucket[],
  folders: Folder[],
  files: StoredFile[],
  activities: ActivityItem[],
  forceMerge = false
): Promise<number> {
  const countPath = 'buckets';
  let syncedCount = 0;

  if (!forceMerge) {
    try {
      const countSnap = await getCountFromServer(
        query(collection(db, 'buckets'), where('ownerId', '==', user.uid), limit(50))
      );
      if (countSnap.data().count > 0) {
        return 0;
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, countPath);
    }
  }

  // Collect existing buckets owned by this user or already public so we don't collide
  const existingOwnedIds = new Set<string>();
  const existingPublicOtherOwnerIds = new Set<string>();
  try {
    const [ownedSnap, publicSnap] = await Promise.all([
      getDocs(query(collection(db, 'buckets'), where('ownerId', '==', user.uid), limit(50))),
      getDocs(query(collection(db, 'buckets'), where('access', '==', 'Publik'), limit(50))),
    ]);
    for (const d of ownedSnap.docs) {
      existingOwnedIds.add(d.id);
    }
    for (const d of publicSnap.docs) {
      const data = d.data();
      if (data.ownerId !== user.uid) {
        existingPublicOtherOwnerIds.add(d.id);
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, countPath);
  }

  // Step 1: Commit new buckets owned by current user first so parent exists() passes for subcollections
  const writableBucketIds = new Set<string>(existingOwnedIds);
  const bucketsToCreate = buckets
    .slice(0, 15)
    .filter((b) => {
      const id = normalizeBucketId(b.id);
      return !existingOwnedIds.has(id) && !existingPublicOtherOwnerIds.has(id);
    });

  if (bucketsToCreate.length > 0) {
    const bucketBatch = writeBatch(db);
    for (const b of bucketsToCreate) {
      const bucketId = normalizeBucketId(b.id);
      writableBucketIds.add(bucketId);
      bucketBatch.set(doc(db, 'buckets', bucketId), {
        id: bucketId,
        name: bucketId,
        description: clampStr(b.description || 'Penyimpanan dokumen cloud akademik', 240),
        region: clampStr(b.region || 'ap-southeast-1 (Jakarta)', 64),
        access: b.access === 'Institusi' ? 'Institusi' : 'Publik',
        ownerId: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      syncedCount += 1;
    }
    try {
      await bucketBatch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'buckets');
    }
  }

  if (writableBucketIds.size === 0) {
    return 0;
  }

  // Check existing folders & files in writable buckets when forceMerge is true
  const existingFolderIds = new Set<string>();
  const existingFileIds = new Set<string>();
  for (const bucketId of writableBucketIds) {
    try {
      const [flSnap, fileSnap] = await Promise.all([
        getDocs(query(collection(db, `buckets/${bucketId}/folders`), limit(60))),
        getDocs(query(collection(db, `buckets/${bucketId}/files`), limit(60))),
      ]);
      for (const d of flSnap.docs) existingFolderIds.add(d.id);
      for (const d of fileSnap.docs) existingFileIds.add(d.id);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, `buckets/${bucketId}`);
    }
  }

  // Step 2: Commit folders level-by-level (root -> child) so parent folder exists() passes
  const candidateFolders = folders
    .slice(0, 50)
    .filter((fl) => writableBucketIds.has(normalizeBucketId(fl.bucketId)));

  const validFolderMap = new Map<string, string>();
  for (const fl of candidateFolders) {
    validFolderMap.set(fl.id, normalizeId(fl.id));
  }

  const folderLevels = sortFoldersTopologically(candidateFolders);
  for (const levelFolders of folderLevels) {
    const toWrite = levelFolders.filter((fl) => !existingFolderIds.has(normalizeId(fl.id)));
    if (toWrite.length === 0) continue;

    const folderBatch = writeBatch(db);
    for (const fl of toWrite) {
      const bucketId = normalizeBucketId(fl.bucketId);
      const folderId = normalizeId(fl.id);
      const parentId = fl.parentId ? validFolderMap.get(fl.parentId) ?? null : null;
      folderBatch.set(doc(db, 'buckets', bucketId, 'folders', folderId), {
        id: folderId,
        bucketId,
        parentId,
        name: clampStr(fl.name || 'Folder', 120),
        ownerId: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      existingFolderIds.add(folderId);
      syncedCount += 1;
    }

    try {
      await folderBatch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'buckets/folders');
    }
  }

  // Step 3: Commit files & activities now that all buckets and folders exist in Firestore
  const filesToWrite = files
    .slice(0, 60)
    .filter(
      (f) =>
        writableBucketIds.has(normalizeBucketId(f.bucketId)) &&
        !existingFileIds.has(normalizeId(f.id))
    );

  const activitiesToWrite = forceMerge ? [] : activities.slice(0, 10);

  if (filesToWrite.length > 0 || activitiesToWrite.length > 0) {
    const tailBatch = writeBatch(db);
    for (const file of filesToWrite) {
      const bucketId = normalizeBucketId(file.bucketId);
      const fileId = normalizeId(file.id);
      const rawFolderId = file.folderId ? validFolderMap.get(file.folderId) ?? null : null;
      const folderId = rawFolderId && existingFolderIds.has(rawFolderId) ? rawFolderId : null;

      tailBatch.set(doc(db, 'buckets', bucketId, 'files', fileId), {
        id: fileId,
        bucketId,
        folderId,
        name: clampStr(file.name || 'dokumen', 180),
        format: file.format,
        mimeType: clampStr(file.mimeType || 'application/octet-stream', 128),
        size: Math.min(52428800, Math.max(0, Number(file.size) || 0)),
        uploadedBy: clampStr(file.uploadedBy || user.displayName || 'Pengguna Cloud', 120),
        diskName: clampStr(file.diskName || file.name, 220),
        ownerId: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      syncedCount += 1;
    }

    for (const act of activitiesToWrite) {
      const actId = normalizeId(act.id);
      tailBatch.set(doc(db, 'activities', actId), {
        id: actId,
        action: act.action,
        title: clampStr(act.title, 180),
        detail: clampStr(act.detail || 'Cloud Bucket Storage', 240),
        visibility: 'public',
        ownerId: user.uid,
        createdAt: serverTimestamp(),
      });
    }

    try {
      await tailBatch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, 'buckets/files');
    }
  }

  return syncedCount;
}

export async function fetchPublicFirestoreBuckets(): Promise<{
  buckets: Bucket[];
  folders: Folder[];
  files: StoredFile[];
}> {
  const buckets: Bucket[] = [];
  const folders: Folder[] = [];
  const files: StoredFile[] = [];

  try {
    const q = query(collection(db, 'buckets'), where('access', '==', 'Publik'), limit(25));
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      buckets.push(mapDocToBucket(d.id, d.data()));
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'buckets');
  }

  for (const b of buckets) {
    const foldersPath = `buckets/${b.id}/folders`;
    try {
      const fSnap = await getDocs(query(collection(db, foldersPath), limit(50)));
      for (const fd of fSnap.docs) {
        const data = fd.data();
        folders.push({
          id: String(data.id || fd.id),
          bucketId: b.id,
          parentId: data.parentId ? String(data.parentId) : null,
          name: String(data.name || fd.id),
          createdAt: toIsoString(data.createdAt),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, foldersPath);
    }

    const filesPath = `buckets/${b.id}/files`;
    try {
      const flSnap = await getDocs(query(collection(db, filesPath), limit(60)));
      for (const fl of flSnap.docs) {
        const data = fl.data();
        files.push({
          id: String(data.id || fl.id),
          bucketId: b.id,
          folderId: data.folderId ? String(data.folderId) : null,
          name: String(data.name || fl.id),
          format: data.format,
          mimeType: String(data.mimeType || 'application/octet-stream'),
          size: Number(data.size) || 0,
          uploadedAt: toIsoString(data.createdAt),
          uploadedBy: String(data.uploadedBy || 'Firebase Sync'),
          diskName: String(data.diskName || ''),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, filesPath);
    }
  }

  return { buckets, folders, files };
}

export async function fetchUserFirestoreState(user: User): Promise<{
  buckets: Bucket[];
  folders: Folder[];
  files: StoredFile[];
}> {
  const bucketMap = new Map<string, Bucket>();
  const folders: Folder[] = [];
  const files: StoredFile[] = [];

  try {
    const [ownedSnap, publicSnap] = await Promise.all([
      getDocs(query(collection(db, 'buckets'), where('ownerId', '==', user.uid), limit(40))),
      getDocs(query(collection(db, 'buckets'), where('access', '==', 'Publik'), limit(25))),
    ]);
    for (const d of ownedSnap.docs) {
      bucketMap.set(d.id, mapDocToBucket(d.id, d.data()));
    }
    for (const d of publicSnap.docs) {
      if (!bucketMap.has(d.id)) {
        bucketMap.set(d.id, mapDocToBucket(d.id, d.data()));
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'buckets');
  }

  const buckets = Array.from(bucketMap.values());
  for (const b of buckets) {
    const foldersPath = `buckets/${b.id}/folders`;
    try {
      const fSnap = await getDocs(query(collection(db, foldersPath), limit(60)));
      for (const fd of fSnap.docs) {
        const data = fd.data();
        folders.push({
          id: String(data.id || fd.id),
          bucketId: b.id,
          parentId: data.parentId ? String(data.parentId) : null,
          name: String(data.name || fd.id),
          createdAt: toIsoString(data.createdAt),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, foldersPath);
    }

    const filesPath = `buckets/${b.id}/files`;
    try {
      const flSnap = await getDocs(query(collection(db, filesPath), limit(60)));
      for (const fl of flSnap.docs) {
        const data = fl.data();
        files.push({
          id: String(data.id || fl.id),
          bucketId: b.id,
          folderId: data.folderId ? String(data.folderId) : null,
          name: String(data.name || fl.id),
          format: data.format,
          mimeType: String(data.mimeType || 'application/octet-stream'),
          size: Number(data.size) || 0,
          uploadedAt: toIsoString(data.createdAt),
          uploadedBy: String(data.uploadedBy || 'Firebase Sync'),
          diskName: String(data.diskName || ''),
        });
      }
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, filesPath);
    }
  }

  return { buckets, folders, files };
}

export function subscribeUserBuckets(
  user: User,
  onUpdate: (buckets: Bucket[]) => void,
  onPermissionError: (err: Error) => void
): Unsubscribe {
  const q = query(collection(db, 'buckets'), where('ownerId', '==', user.uid), limit(50));
  return onSnapshot(
    q,
    (snapshot) => {
      const list: Bucket[] = snapshot.docs.map((d) => mapDocToBucket(d.id, d.data()));
      onUpdate(list);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, 'buckets');
      } catch (wrapped) {
        onPermissionError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
      }
    }
  );
}

export async function syncBucketCreateToFirestore(user: User, bucket: Bucket): Promise<void> {
  const bucketId = normalizeBucketId(bucket.id);
  const path = `buckets/${bucketId}`;
  try {
    await setDoc(doc(db, 'buckets', bucketId), {
      id: bucketId,
      name: bucketId,
      description: clampStr(bucket.description || 'Penyimpanan dokumen cloud institusi', 240),
      region: clampStr(bucket.region || 'ap-southeast-1 (Jakarta)', 64),
      access: bucket.access === 'Institusi' ? 'Institusi' : 'Publik',
      ownerId: user.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function syncBucketDeleteToFirestore(
  bucketId: string,
  folderIds: string[],
  fileIds: string[]
): Promise<void> {
  const cleanBucketId = normalizeBucketId(bucketId);
  try {
    const batch = writeBatch(db);
    for (const fId of fileIds) {
      batch.delete(doc(db, 'buckets', cleanBucketId, 'files', normalizeId(fId)));
    }
    for (const flId of folderIds) {
      batch.delete(doc(db, 'buckets', cleanBucketId, 'folders', normalizeId(flId)));
    }
    batch.delete(doc(db, 'buckets', cleanBucketId));
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `buckets/${cleanBucketId}`);
  }
}

export async function syncFolderCreateToFirestore(user: User, folder: Folder): Promise<void> {
  const bucketId = normalizeBucketId(folder.bucketId);
  const folderId = normalizeId(folder.id);
  const path = `buckets/${bucketId}/folders/${folderId}`;
  try {
    await setDoc(doc(db, 'buckets', bucketId, 'folders', folderId), {
      id: folderId,
      bucketId,
      parentId: folder.parentId ? normalizeId(folder.parentId) : null,
      name: clampStr(folder.name, 120),
      ownerId: user.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function syncFolderDeleteToFirestore(
  bucketId: string,
  deletedFolderIds: string[],
  deletedFileIds: string[]
): Promise<void> {
  const cleanBucketId = normalizeBucketId(bucketId);
  try {
    const batch = writeBatch(db);
    for (const fileId of deletedFileIds) {
      batch.delete(doc(db, 'buckets', cleanBucketId, 'files', normalizeId(fileId)));
    }
    for (const flId of deletedFolderIds) {
      batch.delete(doc(db, 'buckets', cleanBucketId, 'folders', normalizeId(flId)));
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `buckets/${cleanBucketId}/folders`);
  }
}

export async function syncFileCreateToFirestore(user: User, file: StoredFile): Promise<void> {
  const bucketId = normalizeBucketId(file.bucketId);
  const fileId = normalizeId(file.id);
  const path = `buckets/${bucketId}/files/${fileId}`;
  try {
    await setDoc(doc(db, 'buckets', bucketId, 'files', fileId), {
      id: fileId,
      bucketId,
      folderId: file.folderId ? normalizeId(file.folderId) : null,
      name: clampStr(file.name, 180),
      format: file.format,
      mimeType: clampStr(file.mimeType || 'application/octet-stream', 128),
      size: Math.min(52428800, Math.max(0, Number(file.size) || 0)),
      uploadedBy: clampStr(file.uploadedBy || user.displayName || 'Pengguna Cloud', 120),
      diskName: clampStr(file.diskName || file.name, 220),
      ownerId: user.uid,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function syncFileDeleteToFirestore(bucketId: string, fileId: string): Promise<void> {
  const cleanBucketId = normalizeBucketId(bucketId);
  const cleanFileId = normalizeId(fileId);
  const path = `buckets/${cleanBucketId}/files/${cleanFileId}`;
  try {
    await deleteDoc(doc(db, 'buckets', cleanBucketId, 'files', cleanFileId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function syncActivityToFirestore(
  user: User,
  activity: ActivityItem
): Promise<void> {
  const actId = normalizeId(activity.id);
  const path = `activities/${actId}`;
  try {
    await setDoc(doc(db, 'activities', actId), {
      id: actId,
      action: activity.action,
      title: clampStr(activity.title, 180),
      detail: clampStr(activity.detail || 'Cloud Bucket Storage', 240),
      visibility: 'public',
      ownerId: user.uid,
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}
