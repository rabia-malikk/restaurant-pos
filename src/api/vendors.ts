import type { SaveVendorPayload, Vendor } from '@/types';
import { http } from './client';

export const vendorsApi = {
  list: (): Promise<Vendor[]> =>
    http.get<Vendor[]>('/vendors').then((response) => response.data),

  create: (payload: SaveVendorPayload): Promise<Vendor> =>
    http.post<Vendor>('/vendors', payload).then((response) => response.data),

  update: (id: number, payload: SaveVendorPayload): Promise<Vendor> =>
    http.put<Vendor>(`/vendors/${id}`, payload).then((response) => response.data),
};
