import { useState, type FormEvent } from 'react';
import AddIcon from '@mui/icons-material/Add';
import CloseIcon from '@mui/icons-material/Close';
import EditIcon from '@mui/icons-material/Edit';
import ReplayIcon from '@mui/icons-material/Replay';
import SaveIcon from '@mui/icons-material/Save';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControl,
  IconButton,
  InputLabel,
  MenuItem as SelectItem,
  Paper,
  Select,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { inventoryApi } from '@/api/inventory';
import { vendorsApi } from '@/api/vendors';
import { useMenu } from '@/hooks/useMenu';
import { useNotify } from '@/context/NotifyContext';
import { errorMessage } from '@/lib/errors';
import { formatMoney } from '@/lib/format';
import type {
  CreateInventoryItemPayload,
  CreateInventoryUnitPayload,
  InventoryItem,
  ProductionPlanChange,
  ProductionPlanEntry,
} from '@/types';

interface PurchaseRow {
  inventory_item_id: number | '';
  unit_code: string;
  quantity: string;
  unit_cost: string;
}

const blankPurchaseRow = (): PurchaseRow => ({
  inventory_item_id: '',
  unit_code: '',
  quantity: '',
  unit_cost: '',
});

export default function InventoryPage() {
  const queryClient = useQueryClient();
  const notify = useNotify();
  const inventory = useQuery({ queryKey: ['inventory'], queryFn: inventoryApi.get });
  const vendors = useQuery({ queryKey: ['vendors'], queryFn: vendorsApi.list });
  const menu = useMenu();
  const [purchaseRows, setPurchaseRows] = useState<PurchaseRow[]>([blankPurchaseRow()]);
  const [itemDialogOpen, setItemDialogOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null);
  const [itemName, setItemName] = useState('');
  const [itemUnitCode, setItemUnitCode] = useState('');
  const [itemVendorId, setItemVendorId] = useState<number | ''>('');
  const [itemUnitCost, setItemUnitCost] = useState('');
  const [minimumQuantity, setMinimumQuantity] = useState('');
  const [unitDialogOpen, setUnitDialogOpen] = useState(false);
  const [unitName, setUnitName] = useState('');
  const [unitSymbol, setUnitSymbol] = useState('');
  const [unitBaseCode, setUnitBaseCode] = useState('');
  const [unitEquivalentQuantity, setUnitEquivalentQuantity] = useState('1');
  const [editingPlanId, setEditingPlanId] = useState<number | null>(null);
  const [planQuantity, setPlanQuantity] = useState('');

  const refreshInventory = () => {
    queryClient.invalidateQueries({ queryKey: ['inventory'] });
    queryClient.invalidateQueries({ queryKey: ['inventory', 'ingredients'] });
    queryClient.invalidateQueries({ queryKey: ['menu'] });
    queryClient.invalidateQueries({ queryKey: ['vendors'] });
  };

  const saveItem = useMutation({
    mutationFn: ({ id, payload }: { id: number | null; payload: CreateInventoryItemPayload }) =>
      id === null ? inventoryApi.createItem(payload) : inventoryApi.updateItem(id, payload),
    onSuccess: (_result, variables) => {
      refreshInventory();
      notify(variables.id === null ? 'Inventory item added.' : 'Inventory item updated.', 'success');
      setItemDialogOpen(false);
    },
    onError: (error) => notify(errorMessage(error), 'error'),
  });

  const saveUnit = useMutation({
    mutationFn: inventoryApi.createUnit,
    onSuccess: () => {
      refreshInventory();
      notify('Custom unit added.', 'success');
      setUnitDialogOpen(false);
      setUnitName('');
      setUnitSymbol('');
      setUnitEquivalentQuantity('1');
    },
    onError: (error) => notify(errorMessage(error), 'error'),
  });

  const savePurchases = useMutation({
    mutationFn: inventoryApi.addPurchase,
    onSuccess: ({ recorded }) => {
      refreshInventory();
      notify(`${recorded} purchase${recorded === 1 ? '' : 's'} recorded.`, 'success');
      setPurchaseRows([blankPurchaseRow()]);
    },
    onError: (error) => notify(errorMessage(error), 'error'),
  });

  const savePlan = useMutation({
    mutationFn: inventoryApi.saveProductionPlan,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['inventory'] });
      notify('Production plan updated.', 'success');
      setEditingPlanId(null);
    },
    onError: (error) => notify(errorMessage(error), 'error'),
  });

  if (inventory.isLoading || vendors.isLoading || menu.isLoading) {
    return <Box sx={{ display: 'flex', justifyContent: 'center', p: 8 }}><CircularProgress /></Box>;
  }
  if (inventory.isError || vendors.isError || menu.isError || !inventory.data || !vendors.data || !menu.data) {
    return (
      <Box sx={{ p: 3 }}>
        <Alert severity="error">
          {errorMessage(inventory.error || vendors.error || menu.error || new Error('Could not load inventory data.'))}
        </Alert>
      </Box>
    );
  }

  const { items, units, purchases, production_plan: productionPlan } = inventory.data;
  const purchasableItems = items.filter((item) => item.default_vendor_id !== null);
  const itemMasterUnit = units.find((unit) => unit.unit_code === itemUnitCode);
  const masterUnitOptions = editingItem
    ? units.filter((unit) => unit.dimension === editingItem.unit_dimension)
    : units;
  const planByMenuId = new Map(productionPlan.map((entry) => [entry.menu_item_id, entry]));
  const planItems = menu.data.items.filter((item) => planByMenuId.has(item.id));
  const stockValue = items.reduce((total, item) => total + item.stock_value, 0);
  const lowStockCount = items.filter((item) => item.quantity <= item.minimum_quantity).length;

  const openNewItem = () => {
    setEditingItem(null);
    setItemName('');
    setItemUnitCode(units.find((unit) => unit.base_unit_code === null)?.unit_code ?? units[0]?.unit_code ?? '');
    setItemVendorId('');
    setItemUnitCost('');
    setMinimumQuantity('');
    setItemDialogOpen(true);
  };

  const openEditItem = (item: InventoryItem) => {
    setEditingItem(item);
    setItemName(item.item_name);
    setItemUnitCode(item.unit_code);
    setItemVendorId(item.default_vendor_id ?? '');
    setItemUnitCost(String(item.unit_cost));
    setMinimumQuantity(String(item.minimum_quantity));
    setItemDialogOpen(true);
  };

  const changeMasterUnit = (unitCode: string) => {
    const previousUnit = units.find((unit) => unit.unit_code === itemUnitCode);
    const nextUnit = units.find((unit) => unit.unit_code === unitCode);
    if (editingItem && previousUnit && nextUnit && previousUnit.dimension === nextUnit.dimension) {
      const quantityFactor = previousUnit.conversion_to_base / nextUnit.conversion_to_base;
      const costFactor = nextUnit.conversion_to_base / previousUnit.conversion_to_base;
      if (minimumQuantity !== '') setMinimumQuantity(String(Number(minimumQuantity) * quantityFactor));
      if (itemUnitCost !== '') setItemUnitCost(String(Number(itemUnitCost) * costFactor));
    }
    setItemUnitCode(unitCode);
  };

  const handleSaveItem = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    saveItem.mutate({
      id: editingItem?.id ?? null,
      payload: {
        item_name: itemName.trim(),
        unit_code: itemUnitCode,
        vendor_id: itemVendorId === '' ? null : Number(itemVendorId),
        unit_cost: Number(itemUnitCost),
        minimum_quantity: Number(minimumQuantity),
      },
    });
  };

  const selectedPurchaseCount = purchaseRows.filter((row) => row.inventory_item_id !== '').length;
  const updatePurchaseRow = (index: number, patch: Partial<PurchaseRow>) => {
    setPurchaseRows((current) => {
      const next = current.map((row, rowIndex) => rowIndex === index ? { ...row, ...patch } : row);
      const selectedCount = next.filter((row) => row.inventory_item_id !== '').length;
      if (selectedCount < purchasableItems.length && next[next.length - 1]?.inventory_item_id !== '') {
        next.push(blankPurchaseRow());
      } else if (selectedCount >= items.length && next.length > 1 && next[next.length - 1].inventory_item_id === '') {
        next.pop();
      }
      return next.length ? next : [blankPurchaseRow()];
    });
  };

  const selectPurchaseItem = (index: number, value: string) => {
    if (!value) {
      updatePurchaseRow(index, blankPurchaseRow());
      return;
    }
    const item = purchasableItems.find((candidate) => candidate.id === Number(value));
    if (!item) return;
    updatePurchaseRow(index, {
      inventory_item_id: item.id,
      unit_code: item.unit_code,
      quantity: '',
      unit_cost: String(item.unit_cost),
    });
  };

  const changePurchaseUnit = (index: number, unitCode: string) => {
    const row = purchaseRows[index];
    const item = items.find((candidate) => candidate.id === row.inventory_item_id);
    const selectedUnit = units.find((unit) => unit.unit_code === unitCode);
    const itemUnit = units.find((unit) => unit.unit_code === item?.unit_code);
    if (!item || !selectedUnit || !itemUnit) return;
    const convertedCost = item.unit_cost * selectedUnit.conversion_to_base / itemUnit.conversion_to_base;
    updatePurchaseRow(index, { unit_code: unitCode, unit_cost: String(convertedCost) });
  };

  const handleRecordPurchases = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const filledRows = purchaseRows.filter((row) => row.inventory_item_id !== '');
    if (filledRows.length === 0 || filledRows.some((row) =>
      !row.unit_code ||
      !Number.isFinite(Number(row.quantity)) ||
      Number(row.quantity) <= 0 ||
      !Number.isFinite(Number(row.unit_cost)) ||
      Number(row.unit_cost) < 0,
    )) {
      notify('Complete the item, unit, quantity, and unit price for each purchase.', 'error');
      return;
    }
    savePurchases.mutate({
      items: filledRows.map((row) => ({
        inventory_item_id: Number(row.inventory_item_id),
        unit_code: row.unit_code,
        quantity: Number(row.quantity),
        unit_cost: Number(row.unit_cost),
      })),
    });
  };

  const handleSaveUnit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    saveUnit.mutate({
      unit_name: unitName.trim(),
      symbol: unitSymbol.trim(),
      based_on_unit_code: unitBaseCode,
      equivalent_quantity: Number(unitEquivalentQuantity),
    } satisfies CreateInventoryUnitPayload);
  };

  const editPlan = (entry: ProductionPlanEntry) => {
    setEditingPlanId(entry.menu_item_id);
    setPlanQuantity(String(entry.quantity));
  };

  const savePlanEntry = (entry: ProductionPlanEntry, useSuggested = false) => {
    const quantity = Number(planQuantity);
    if (!useSuggested && (!Number.isInteger(quantity) || quantity < 0)) {
      notify('Planned quantities must be whole numbers of zero or more.', 'error');
      return;
    }
    const change: ProductionPlanChange = useSuggested
      ? { menu_item_id: entry.menu_item_id, use_suggested: true }
      : { menu_item_id: entry.menu_item_id, quantity };
    savePlan.mutate([change]);
  };

  return (
    <Box sx={{ p: { xs: 2, md: 3 }, maxWidth: 1400, mx: 'auto' }}>
      <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} spacing={2} sx={{ mb: 3 }}>
        <Box>
          <Typography variant="h4" fontWeight={800}>Inventory MRP</Typography>
          <Typography color="text.secondary">Manage ingredient masters, purchases, stock, and production planning.</Typography>
        </Box>
        <Button variant="contained" startIcon={<AddIcon />} onClick={openNewItem}>Add inventory item</Button>
      </Stack>

      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', md: 'repeat(4, 1fr)' }, gap: 2, mb: 3 }}>
        {[
          { label: 'Inventory items', value: items.length },
          { label: 'Low stock', value: lowStockCount, alert: lowStockCount > 0 },
          { label: 'Stock value', value: formatMoney(stockValue) },
          { label: 'Recipe ingredients', value: items.reduce((sum, item) => sum + item.recipes.length, 0) },
        ].map((stat) => (
          <Card key={stat.label} variant="outlined" sx={stat.alert ? { borderColor: 'error.main', color: 'error.main' } : undefined}>
            <CardContent>
              <Typography variant="body2" color={stat.alert ? 'error.main' : 'text.secondary'}>{stat.label}</Typography>
              <Typography variant="h5" fontWeight={800}>{stat.value}</Typography>
            </CardContent>
          </Card>
        ))}
      </Box>

      <Stack spacing={3}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Stack direction={{ xs: 'column', sm: 'row' }} alignItems={{ sm: 'center' }} justifyContent="space-between" spacing={1} sx={{ mb: 1 }}>
            <Box>
              <Typography variant="h6" fontWeight={700}>Item master</Typography>
              <Typography variant="body2" color="text.secondary">On-hand quantity is calculated from purchases and served sales.</Typography>
            </Box>
            <Button startIcon={<AddIcon />} onClick={() => setUnitDialogOpen(true)}>Add custom unit</Button>
          </Stack>
          <TableContainer>
            <Table size="small">
              <TableHead><TableRow>
                <TableCell>Item</TableCell><TableCell>Unit</TableCell><TableCell align="right">Unit price</TableCell>
                <TableCell>Default vendor</TableCell><TableCell align="right">On hand</TableCell><TableCell align="right">Minimum</TableCell>
                <TableCell align="right">Stock value</TableCell><TableCell>Status</TableCell><TableCell />
              </TableRow></TableHead>
              <TableBody>
                {items.map((item) => {
                  const low = item.quantity <= item.minimum_quantity;
                  return (
                    <TableRow
                      key={item.id}
                      sx={low ? {
                        bgcolor: '#ffebee',
                        animation: 'inventory-pulse 1.8s ease-in-out infinite',
                        '@keyframes inventory-pulse': { '50%': { bgcolor: '#ffcdd2' } },
                      } : undefined}
                    >
                      <TableCell>
                        <Typography fontWeight={600}>{item.item_name}</Typography>
                        {item.recipes.length > 0 && <Typography variant="caption" color="text.secondary">Used in {item.recipes.length} menu recipe(s)</Typography>}
                      </TableCell>
                      <TableCell>{item.unit}</TableCell>
                      <TableCell align="right">{formatMoney(item.unit_cost)}</TableCell>
                      <TableCell>{item.default_vendor_name ?? 'Not assigned'}</TableCell>
                      <TableCell align="right">{item.quantity.toLocaleString()}</TableCell>
                      <TableCell align="right">{item.minimum_quantity.toLocaleString()}</TableCell>
                      <TableCell align="right">{formatMoney(item.stock_value)}</TableCell>
                      <TableCell><Chip size="small" color={low ? 'error' : 'success'} label={low ? 'Low stock' : 'In stock'} /></TableCell>
                      <TableCell align="right">
                        <Tooltip title="Edit item master">
                          <IconButton aria-label={`Edit ${item.item_name}`} onClick={() => openEditItem(item)}><EditIcon /></IconButton>
                        </Tooltip>
                      </TableCell>
                    </TableRow>
                  );
                })}
                {items.length === 0 && <TableRow><TableCell colSpan={9} align="center">No inventory items yet. Add ingredients to begin.</TableCell></TableRow>}
              </TableBody>
            </Table>
          </TableContainer>
        </Paper>

        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" fontWeight={700} sx={{ mb: 1 }}>Record purchases</Typography>
          {items.length === 0 ? (
            <Alert severity="info">Create inventory item masters before recording purchases.</Alert>
          ) : purchasableItems.length === 0 ? (
            <Alert severity="info">Assign a default vendor to at least one inventory item before recording purchases.</Alert>
          ) : (
            <Box component="form" onSubmit={handleRecordPurchases}>
              <Stack spacing={1.5}>
                {purchaseRows.map((row, index) => {
                  const item = items.find((candidate) => candidate.id === row.inventory_item_id);
                  const compatibleUnits = units.filter((unit) => unit.dimension === item?.unit_dimension);
                  return (
                    <Box key={index} sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr', lg: '1.5fr 1fr 1fr 1fr' }, gap: 1.5 }}>
                      <FormControl size="small">
                        <InputLabel id={`purchase-item-${index}`}>Inventory item</InputLabel>
                        <Select
                          labelId={`purchase-item-${index}`}
                          value={row.inventory_item_id}
                          label="Inventory item"
                          onChange={(event) => selectPurchaseItem(index, String(event.target.value))}
                        >
                          <SelectItem value=""><em>Select item</em></SelectItem>
                          {items.map((option) => (
                            <SelectItem
                              key={option.id}
                              value={option.id}
                              disabled={!option.default_vendor_id || purchaseRows.some((other, otherIndex) =>
                                otherIndex !== index && other.inventory_item_id === option.id,
                              )}
                            >
                              {option.default_vendor_name
                                ? `${option.item_name} · ${option.default_vendor_name}`
                                : `${option.item_name} · Assign vendor first`}
                            </SelectItem>
                          ))}
                        </Select>
                      </FormControl>
                      <FormControl size="small" disabled={!item} required={Boolean(item)}>
                        <InputLabel id={`purchase-unit-${index}`}>Unit</InputLabel>
                        <Select
                          labelId={`purchase-unit-${index}`}
                          value={row.unit_code}
                          label="Unit"
                          onChange={(event) => changePurchaseUnit(index, String(event.target.value))}
                        >
                          {compatibleUnits.map((unit) => (
                            <SelectItem key={unit.unit_code} value={unit.unit_code}>{unit.unit_name} ({unit.symbol})</SelectItem>
                          ))}
                        </Select>
                      </FormControl>
                      <TextField
                        label="Quantity"
                        type="number"
                        size="small"
                        value={row.quantity}
                        disabled={!item}
                        onChange={(event) => updatePurchaseRow(index, { quantity: event.target.value })}
                        inputProps={{ min: 0.000001, step: 'any' }}
                        required={Boolean(item)}
                      />
                      <TextField
                        label="Unit price"
                        type="number"
                        size="small"
                        value={row.unit_cost}
                        disabled={!item}
                        onChange={(event) => updatePurchaseRow(index, { unit_cost: event.target.value })}
                        inputProps={{ min: 0, step: 'any' }}
                        required={Boolean(item)}
                      />
                    </Box>
                  );
                })}
                <Box><Button type="submit" variant="contained" disabled={savePurchases.isPending || selectedPurchaseCount === 0}>Record purchases</Button></Box>
              </Stack>
            </Box>
          )}
        </Paper>

        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" fontWeight={700} sx={{ mb: 1 }}>Automatic production plan</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
            Suggested quantities are calculated from current stock and configured recipes. Use the edit control to override a suggestion.
          </Typography>
          <TableContainer>
            <Table size="small">
              <TableHead><TableRow>
                <TableCell>Menu item</TableCell><TableCell align="right">Suggested</TableCell>
                <TableCell align="right">Planned quantity</TableCell><TableCell>Status</TableCell><TableCell align="right">Edit</TableCell>
              </TableRow></TableHead>
              <TableBody>
                {planItems.map((menuItem) => {
                  const plan = planByMenuId.get(menuItem.id)!;
                  const editing = editingPlanId === plan.menu_item_id;
                  return (
                    <TableRow key={plan.menu_item_id}>
                      <TableCell>{menuItem.name}</TableCell>
                      <TableCell align="right">{plan.suggested_quantity}</TableCell>
                      <TableCell align="right">
                        {editing ? (
                          <TextField
                            size="small"
                            type="number"
                            value={planQuantity}
                            onChange={(event) => setPlanQuantity(event.target.value)}
                            inputProps={{ min: 0, step: 1 }}
                            sx={{ width: 120 }}
                          />
                        ) : plan.quantity}
                      </TableCell>
                      <TableCell><Chip size="small" label={plan.is_manual ? 'Manual override' : 'Automatic'} color={plan.is_manual ? 'warning' : 'default'} /></TableCell>
                      <TableCell align="right">
                        {editing ? (
                          <Stack direction="row" justifyContent="flex-end">
                            <Tooltip title="Save quantity"><span><IconButton aria-label="Save production quantity" disabled={savePlan.isPending} onClick={() => savePlanEntry(plan)}><SaveIcon /></IconButton></span></Tooltip>
                            <Tooltip title="Cancel"><IconButton aria-label="Cancel edit" onClick={() => setEditingPlanId(null)}><CloseIcon /></IconButton></Tooltip>
                          </Stack>
                        ) : (
                          <Stack direction="row" justifyContent="flex-end">
                            {plan.is_manual && (
                              <Tooltip title="Use automatic suggestion">
                                <span><IconButton aria-label={`Reset ${menuItem.name} to suggestion`} disabled={savePlan.isPending} onClick={() => savePlanEntry(plan, true)}><ReplayIcon /></IconButton></span>
                              </Tooltip>
                            )}
                            <Tooltip title="Edit quantity"><IconButton aria-label={`Edit ${menuItem.name} plan`} onClick={() => editPlan(plan)}><EditIcon /></IconButton></Tooltip>
                          </Stack>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
                {planItems.length === 0 && <TableRow><TableCell colSpan={5} align="center">Configure recipes in Menu to generate a production plan.</TableCell></TableRow>}
              </TableBody>
            </Table>
          </TableContainer>
        </Paper>

        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" fontWeight={700} sx={{ mb: 1 }}>Recent purchase history</Typography>
          <TableContainer>
            <Table size="small">
              <TableHead><TableRow><TableCell>Date</TableCell><TableCell>Item</TableCell><TableCell>Vendor</TableCell><TableCell align="right">Quantity</TableCell><TableCell align="right">Unit price</TableCell></TableRow></TableHead>
              <TableBody>
                {purchases.slice(0, 10).map((purchase) => (
                  <TableRow key={purchase.id}>
                    <TableCell>{new Date(purchase.purchased_at).toLocaleString()}</TableCell>
                    <TableCell>{purchase.item_name}</TableCell>
                    <TableCell>{purchase.vendor_name ?? '—'}</TableCell>
                    <TableCell align="right">{purchase.quantity.toLocaleString()} {purchase.unit}</TableCell>
                    <TableCell align="right">{formatMoney(purchase.unit_cost)}</TableCell>
                  </TableRow>
                ))}
                {purchases.length === 0 && <TableRow><TableCell colSpan={5} align="center">No purchases recorded yet.</TableCell></TableRow>}
              </TableBody>
            </Table>
          </TableContainer>
        </Paper>

        <Paper variant="outlined" sx={{ p: 2 }}>
          <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1 }}>
            <Box><Typography variant="h6" fontWeight={700}>Unit library</Typography><Typography variant="body2" color="text.secondary">Standard culinary units and admin-added custom units.</Typography></Box>
            <Button startIcon={<AddIcon />} onClick={() => setUnitDialogOpen(true)}>Add custom unit</Button>
          </Stack>
          <Divider sx={{ mb: 1 }} />
          <Stack direction="row" flexWrap="wrap" gap={1}>
            {units.map((unit) => <Chip key={unit.unit_code} variant="outlined" label={`${unit.unit_name} (${unit.symbol})${unit.is_custom ? ' · custom' : ''}`} />)}
          </Stack>
        </Paper>
      </Stack>

      <Dialog open={itemDialogOpen} onClose={() => setItemDialogOpen(false)} fullWidth maxWidth="sm">
        <Box component="form" onSubmit={handleSaveItem}>
          <DialogTitle>{editingItem ? 'Edit inventory item' : 'Add inventory item'}</DialogTitle>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <TextField label="Item name" value={itemName} onChange={(event) => setItemName(event.target.value)} required autoFocus />
              <FormControl required>
                <InputLabel id="master-unit-label">Unit</InputLabel>
                <Select labelId="master-unit-label" value={itemUnitCode} label="Unit" onChange={(event) => changeMasterUnit(String(event.target.value))}>
                  {masterUnitOptions.map((unit) => <SelectItem key={unit.unit_code} value={unit.unit_code}>{unit.unit_name} ({unit.symbol})</SelectItem>)}
                </Select>
              </FormControl>
              <FormControl>
                <InputLabel id="master-vendor-label">Default vendor</InputLabel>
                <Select
                  labelId="master-vendor-label"
                  value={itemVendorId}
                  label="Default vendor"
                  onChange={(event) => setItemVendorId(event.target.value === '' ? '' : Number(event.target.value))}
                >
                  <SelectItem value=""><em>Not assigned</em></SelectItem>
                  {vendors.data.map((vendor) => (
                    <SelectItem key={vendor.id} value={vendor.id}>{vendor.vendor_name}</SelectItem>
                  ))}
                </Select>
              </FormControl>
              <Typography variant="caption" color="text.secondary">
                Purchases recorded for this item will use its default vendor.
              </Typography>
              <TextField
                label={`Unit price${itemMasterUnit ? ` (${itemMasterUnit.symbol})` : ''}`}
                type="number"
                value={itemUnitCost}
                onChange={(event) => setItemUnitCost(event.target.value)}
                required
                inputProps={{ min: 0, step: 'any' }}
              />
              <TextField
                label={`Minimum quantity${itemMasterUnit ? ` (${itemMasterUnit.symbol})` : ''}`}
                type="number"
                value={minimumQuantity}
                onChange={(event) => setMinimumQuantity(event.target.value)}
                required
                inputProps={{ min: 0, step: 'any' }}
              />
              {editingItem && <Typography variant="body2" color="text.secondary">Current on-hand: {editingItem.quantity.toLocaleString()} {editingItem.unit}. On-hand stock is changed by purchases and serving, not here.</Typography>}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setItemDialogOpen(false)}>Cancel</Button>
            <Button type="submit" variant="contained" disabled={saveItem.isPending}>Save item</Button>
          </DialogActions>
        </Box>
      </Dialog>

      <Dialog open={unitDialogOpen} onClose={() => setUnitDialogOpen(false)} fullWidth maxWidth="sm">
        <Box component="form" onSubmit={handleSaveUnit}>
          <DialogTitle>Add custom unit</DialogTitle>
          <DialogContent>
            <Stack spacing={2} sx={{ pt: 1 }}>
              <TextField label="Unit name" value={unitName} onChange={(event) => setUnitName(event.target.value)} required autoFocus />
              <TextField label="Symbol" value={unitSymbol} onChange={(event) => setUnitSymbol(event.target.value)} required />
              <FormControl required>
                <InputLabel id="unit-base-label">Based on unit</InputLabel>
                <Select labelId="unit-base-label" value={unitBaseCode} label="Based on unit" onChange={(event) => setUnitBaseCode(String(event.target.value))}>
                  {units.map((unit) => <SelectItem key={unit.unit_code} value={unit.unit_code}>{unit.unit_name} ({unit.symbol})</SelectItem>)}
                </Select>
              </FormControl>
              <TextField
                label="Equivalent quantity"
                type="number"
                value={unitEquivalentQuantity}
                onChange={(event) => setUnitEquivalentQuantity(event.target.value)}
                required
                inputProps={{ min: 0.000001, step: 'any' }}
                helperText="For example, one crate may equal 24 each."
              />
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setUnitDialogOpen(false)}>Cancel</Button>
            <Button type="submit" variant="contained" disabled={saveUnit.isPending}>Add unit</Button>
          </DialogActions>
        </Box>
      </Dialog>
    </Box>
  );
}
