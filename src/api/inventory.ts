import type {
  CreateInventoryItemPayload,
  CreateInventoryPurchasePayload,
  CreateInventoryUnitPayload,
  InventoryIngredientOption,
  InventorySummary,
  InventoryResponse,
  ProductionPlanChange,
  ProductionPlanEntry,
  UpdateInventoryItemPayload,
} from '@/types';
import { http } from './client';

export const inventoryApi = {
  get: (): Promise<InventoryResponse> =>
    http.get<InventoryResponse>('/inventory').then((r) => r.data),

  ingredients: (): Promise<InventoryIngredientOption[]> =>
    http.get<InventoryIngredientOption[]>('/inventory/ingredients').then((r) => r.data),

  summary: (): Promise<InventorySummary> =>
    http.get<InventorySummary>('/inventory/summary').then((r) => r.data),

  addPurchase: (purchase: CreateInventoryPurchasePayload): Promise<{ recorded: number }> =>
    http.post<{ recorded: number }>('/inventory/purchases', purchase).then((r) => r.data),

  createItem: (payload: CreateInventoryItemPayload): Promise<void> =>
    http.post('/inventory/items', payload).then(() => undefined),

  updateItem: (id: number, payload: UpdateInventoryItemPayload): Promise<void> =>
    http.put(`/inventory/items/${id}`, payload).then(() => undefined),

  createUnit: (payload: CreateInventoryUnitPayload): Promise<void> =>
    http.post('/inventory/units', payload).then(() => undefined),

  saveProductionPlan: (changes: ProductionPlanChange[]): Promise<ProductionPlanEntry[]> =>
    http.put<ProductionPlanEntry[]>('/inventory/production-plan', { items: changes }).then((r) => r.data),
};
