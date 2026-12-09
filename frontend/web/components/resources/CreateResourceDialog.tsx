'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import PhotoDropzone, { preparePhotos, releasePhotos, type PendingPhoto } from '../PhotoDropzone';
import { uploadInOrder } from '../../lib/upload-photo';
import { createResource, resourceHref, uploadResourceImage } from '../../lib/resources-api';

type Category = { id: string; name: string };

const inputClass = 'w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-800 outline-none transition placeholder:text-slate-400 focus:border-emerald-600 focus:ring-4 focus:ring-emerald-600/10 disabled:bg-slate-50 disabled:text-slate-500';
const buttonClass = 'inline-flex items-center justify-center rounded-xl bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50';
const secondaryClass = 'rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50';

/**
 * "List a resource": creates the listing, then uploads its photos one per request. When every photo
 * is in, it opens the new listing's page. If some photos fail, the listing is kept and the form only
 * offers "Retry failed photos" or "Finish without them" (the listing fields are locked, so a retry
 * can never create a second listing).
 */
export default function CreateResourceDialog({ categories, onClose }: { categories: Category[]; onClose: () => void }) {
  const router = useRouter();
  const [photos, setPhotos] = useState<PendingPhoto[]>([]);
  const [photoErrors, setPhotoErrors] = useState<string[]>([]);
  // Set when the listing was created but some photos failed.
  const [savedId, setSavedId] = useState<string | null>(null);
  const [uploadStep, setUploadStep] = useState<{ current: number; total: number } | null>(null);
  const [busy, setBusy] = useState(false);
  // Stays true while navigating to the new listing, so a second click cannot create a duplicate.
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState('');
  // Preview URLs still alive, released on unmount (including when we navigate to the listing).
  const previewUrls = useRef(new Set<string>());

  useEffect(() => {
    const urls = previewUrls.current;
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, []);

  const locked = busy || leaving;

  function addPhotos(files: File[]) {
    const { added, errors } = preparePhotos(files, photos.length);
    added.forEach((photo) => previewUrls.current.add(photo.previewUrl));
    setPhotos((previous) => [...previous, ...added]);
    setPhotoErrors(errors);
  }

  function forget(photo: PendingPhoto) {
    releasePhotos([photo]);
    previewUrls.current.delete(photo.previewUrl);
    setPhotos((previous) => previous.filter((p) => p.key !== photo.key));
  }

  function removePhoto(key: string) {
    const photo = photos.find((p) => p.key === key);
    if (!photo) return;
    forget(photo);
    setPhotoErrors([]);
  }

  function updatePhoto(key: string, patch: Partial<PendingPhoto>) {
    setPhotos((previous) => previous.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  }

  function openListing(id: string) {
    setLeaving(true);
    router.push(resourceHref(id));
  }

  /** Closing after the listing exists opens it; closing mid-upload is ignored. */
  function close() {
    if (locked) return;
    if (savedId) openListing(savedId);
    else onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    setPhotoErrors([]);
    try {
      // Step 1: create the listing (skipped when retrying photos for a listing that already exists).
      let id = savedId;
      if (!id) {
        const data = new FormData(event.currentTarget);
        const created = await createResource({
          title: String(data.get('title') || '').trim(),
          description: String(data.get('description') || '').trim(),
          categoryId: String(data.get('categoryId') || ''),
          itemCondition: String(data.get('itemCondition') || 'good'),
          maxLoanDays: Number(data.get('maxLoanDays') || 7),
          pickupLocation: String(data.get('pickupLocation') || '').trim(),
          borrowingRules: String(data.get('borrowingRules') || '').trim(),
        });
        if (!created.ok) {
          if (created.status === 401) { router.replace('/login'); return; }
          throw new Error(created.message);
        }
        id = created.data.id;
      }

      // Step 2: upload photos one at a time. Successful ones leave the list; failed ones stay for a retry.
      const listingId = id;
      const queue = [...photos];
      const { failed, unauthorised } = await uploadInOrder(
        queue,
        (photo) => uploadResourceImage(listingId, photo.file, (progress) => updatePhoto(photo.key, { progress })),
        {
          onStart: (photo, index) => {
            setUploadStep({ current: index + 1, total: queue.length });
            updatePhoto(photo.key, { status: 'uploading', progress: 0, error: undefined });
          },
          onDone: (photo, result) => {
            if (result.ok) forget(photo);
            else updatePhoto(photo.key, { status: 'failed', progress: 0, error: result.message });
          },
        },
      );
      if (unauthorised) { router.replace('/login'); return; }

      if (failed.length) {
        setSavedId(listingId);
        setPhotoErrors(failed.map((f) => `"${f.item.file.name}" ${f.message}`));
        const n = failed.length;
        setError(`Your listing was saved, but ${n} photo${n === 1 ? '' : 's'} could not be uploaded. Retry, or finish without ${n === 1 ? 'it' : 'them'}.`);
        return;
      }
      openListing(listingId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create the listing.');
    } finally {
      setBusy(false);
      setUploadStep(null);
    }
  }

  const submitLabel = leaving
    ? 'Opening your listing…'
    : uploadStep
      ? `Uploading photo ${uploadStep.current} of ${uploadStep.total}…`
      : busy
        ? 'Publishing…'
        : savedId
          ? 'Retry failed photos'
          : 'Publish listing';

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-slate-950/45 p-0 backdrop-blur-sm sm:items-center sm:p-5" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <section role="dialog" aria-modal="true" aria-labelledby="create-title" className="max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-t-3xl bg-white p-6 shadow-2xl sm:rounded-3xl sm:p-8">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-[0.18em] text-emerald-700">Share with students</p>
            <h2 id="create-title" className="mt-1 text-2xl font-semibold">List a resource</h2>
            <p className="mt-2 text-sm text-slate-500">Add the basics. You can share pickup details with the borrower.</p>
          </div>
          <button type="button" aria-label="Close dialog" disabled={locked} onClick={close} className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-slate-100 text-slate-600 hover:bg-slate-200 disabled:opacity-50">✕</button>
        </div>
        <form onSubmit={submit} aria-busy={locked} className="mt-6 space-y-4">
          {/* Locked once the listing is saved: retrying only re-sends the photos. */}
          <fieldset disabled={locked || savedId !== null} className="space-y-4">
            <div><label className="mb-1.5 block text-sm font-semibold" htmlFor="resource-title">Resource name *</label><input id="resource-title" name="title" className={inputClass} placeholder="e.g. Casio scientific calculator" minLength={2} maxLength={150} required /></div>
            <div><label className="mb-1.5 block text-sm font-semibold" htmlFor="resource-category">Category *</label><select id="resource-category" name="categoryId" className={inputClass} required defaultValue=""><option value="" disabled>Select a category</option>{categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>{categories.length === 0 && <p className="mt-1 text-xs text-amber-700">No categories were returned by the API. Check whether resource categories are seeded in the database.</p>}</div>
            <div><label className="mb-1.5 block text-sm font-semibold" htmlFor="resource-description">Description</label><textarea id="resource-description" name="description" className={inputClass} rows={3} maxLength={2000} placeholder="Condition, included accessories, or useful details…" /></div>
            <div className="grid gap-4 sm:grid-cols-2"><div><label className="mb-1.5 block text-sm font-semibold" htmlFor="resource-condition">Condition</label><select id="resource-condition" name="itemCondition" className={inputClass} defaultValue="good"><option value="new">New</option><option value="good">Good</option><option value="fair">Fair</option><option value="worn">Worn</option></select></div><div><label className="mb-1.5 block text-sm font-semibold" htmlFor="resource-days">Max loan duration</label><select id="resource-days" name="maxLoanDays" className={inputClass} defaultValue="7">{[1,2,3,5,7,10,14,21,30].map((n) => <option key={n} value={n}>{n} {n === 1 ? 'day' : 'days'}</option>)}</select></div></div>
            <div><label className="mb-1.5 block text-sm font-semibold" htmlFor="resource-pickup">Pickup location</label><input id="resource-pickup" name="pickupLocation" className={inputClass} maxLength={150} placeholder="e.g. Department building lobby" /></div>
            <div><label className="mb-1.5 block text-sm font-semibold" htmlFor="resource-rules">Borrowing rules</label><textarea id="resource-rules" name="borrowingRules" className={inputClass} rows={2} maxLength={1000} placeholder="Any conditions for borrowing…" /></div>
          </fieldset>
          <div>
            <p className="text-sm font-semibold">Photos (optional)</p>
            <p className="mb-2 text-xs text-slate-500">Shown with your listing. Location data is removed from every photo.</p>
            <PhotoDropzone photos={photos} errors={photoErrors} disabled={locked} onAdd={addPhotos} onRemove={removePhoto} />
          </div>
          {error && <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2.5 text-sm text-rose-700">{error}</p>}
          <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
            {savedId ? (
              <button type="button" disabled={locked} onClick={() => openListing(savedId)} className={secondaryClass}>Finish without them</button>
            ) : (
              <button type="button" disabled={locked} onClick={close} className={secondaryClass}>Cancel</button>
            )}
            <button className={buttonClass} type="submit" disabled={locked || categories.length === 0 || (savedId !== null && photos.length === 0)}>{submitLabel}</button>
          </div>
        </form>
      </section>
    </div>
  );
}
