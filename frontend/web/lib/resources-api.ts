// Browser-side client for creating resource listings. Shared fetch helpers live in ./api-client.

import { call, json } from './api-client';
import { uploadPhotoTo } from './upload-photo';

export type NewResource = {
  title: string;
  description: string;
  categoryId: string;
  itemCondition: string;
  maxLoanDays: number;
  pickupLocation: string;
  borrowingRules: string;
};

export const createResource = (resource: NewResource) => call<{ id: string }>('/resources', json('POST', resource));

/** Uploads one photo to a listing the caller owns (the API checks ownership and the 5-photo cap). */
export const uploadResourceImage = (resourceId: string, file: File, onProgress: (percent: number) => void) =>
  uploadPhotoTo(`/resources/${encodeURIComponent(resourceId)}/images`, file, onProgress);

export const resourceHref = (resourceId: string) => `/resources/${encodeURIComponent(resourceId)}`;
