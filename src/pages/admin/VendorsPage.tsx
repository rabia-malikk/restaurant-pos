import { useState, type FormEvent } from 'react';
import AddIcon from '@mui/icons-material/Add';
import EditIcon from '@mui/icons-material/Edit';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
  useMediaQuery,
  useTheme,
} from '@mui/material';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { vendorsApi } from '@/api/vendors';
import { useNotify } from '@/context/NotifyContext';
import { errorMessage } from '@/lib/errors';
import type { SaveVendorPayload, Vendor } from '@/types';

const emptyVendor: SaveVendorPayload = {
  vendor_name: '',
  contact_name: '',
  phone: '',
  email: '',
  address: '',
};

export default function VendorsPage() {
  const queryClient = useQueryClient();
  const notify = useNotify();
  const theme = useTheme();
  const compact = useMediaQuery(theme.breakpoints.down('md'));
  const vendors = useQuery({ queryKey: ['vendors'], queryFn: vendorsApi.list });
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingVendor, setEditingVendor] = useState<Vendor | null>(null);
  const [fields, setFields] = useState<SaveVendorPayload>(emptyVendor);

  const saveVendor = useMutation({
    mutationFn: ({ id, payload }: { id: number | null; payload: SaveVendorPayload }) =>
      id === null ? vendorsApi.create(payload) : vendorsApi.update(id, payload),
    onSuccess: (_vendor, variables) => {
      queryClient.invalidateQueries({ queryKey: ['vendors'] });
      notify(variables.id === null ? 'Vendor created.' : 'Vendor updated.', 'success');
      setDialogOpen(false);
      setEditingVendor(null);
      setFields(emptyVendor);
    },
    onError: (error) => notify(errorMessage(error), 'error'),
  });

  const openCreateDialog = () => {
    setEditingVendor(null);
    setFields(emptyVendor);
    setDialogOpen(true);
  };

  const openEditDialog = (vendor: Vendor) => {
    setEditingVendor(vendor);
    setFields({
      vendor_name: vendor.vendor_name,
      contact_name: vendor.contact_name ?? '',
      phone: vendor.phone ?? '',
      email: vendor.email ?? '',
      address: vendor.address ?? '',
    });
    setDialogOpen(true);
  };

  const closeDialog = () => {
    if (saveVendor.isPending) return;
    setDialogOpen(false);
  };

  const handleSave = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    saveVendor.mutate({
      id: editingVendor?.id ?? null,
      payload: {
        vendor_name: fields.vendor_name.trim(),
        contact_name: fields.contact_name?.trim() || null,
        phone: fields.phone?.trim() || null,
        email: fields.email?.trim() || null,
        address: fields.address?.trim() || null,
      },
    });
  };

  if (vendors.isLoading) {
    return <Box sx={{ display: 'grid', placeItems: 'center', p: 6 }}><CircularProgress aria-label="Loading vendors" /></Box>;
  }
  if (vendors.isError || !vendors.data) {
    return <Box sx={{ p: 3 }}><Alert severity="error">{errorMessage(vendors.error || new Error('Could not load vendors.'))}</Alert></Box>;
  }

  const renderEditButton = (vendor: Vendor) => (
    <IconButton aria-label={`Edit ${vendor.vendor_name}`} onClick={() => openEditDialog(vendor)}>
      <EditIcon />
    </IconButton>
  );

  return (
    <Box sx={{ p: { xs: 1.5, sm: 2, md: 3 }, maxWidth: 1200, mx: 'auto', display: 'grid', gap: 2 }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 2 }}>
        <Box>
          <Typography variant="h5">Vendors</Typography>
          <Typography color="text.secondary">Create suppliers and set a default vendor on each inventory item.</Typography>
        </Box>
        <Button variant="contained" startIcon={<AddIcon />} onClick={openCreateDialog}>Add vendor</Button>
      </Box>

      <Alert severity="info">
        Vendor records are retained so existing inventory items and purchase history keep their supplier details.
      </Alert>

      {compact ? (
        <Box sx={{ display: 'grid', gap: 1.5 }}>
          {vendors.data.map((vendor) => (
            <Paper key={vendor.id} variant="outlined" sx={{ p: 1.5, display: 'grid', gap: 1 }}>
              <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 1 }}>
                <Box sx={{ minWidth: 0 }}>
                  <Typography fontWeight={700} sx={{ overflowWrap: 'anywhere' }}>{vendor.vendor_name}</Typography>
                  {vendor.contact_name && <Typography variant="body2">{vendor.contact_name}</Typography>}
                </Box>
                {renderEditButton(vendor)}
              </Box>
              <Box sx={{ display: 'grid', gap: 0.5 }}>
                {vendor.phone && <Typography variant="body2" color="text.secondary">{vendor.phone}</Typography>}
                {vendor.email && <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>{vendor.email}</Typography>}
                {vendor.address && <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>{vendor.address}</Typography>}
                <Typography variant="caption" color="text.secondary">
                  Linked to {vendor.assigned_item_count} inventory item{vendor.assigned_item_count === 1 ? '' : 's'}
                </Typography>
              </Box>
            </Paper>
          ))}
          {vendors.data.length === 0 && <Paper variant="outlined" sx={{ p: 2 }}><Typography color="text.secondary">No vendors yet. Add one to link it to inventory items.</Typography></Paper>}
        </Box>
      ) : (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Vendor</TableCell>
                <TableCell>Contact</TableCell>
                <TableCell>Phone</TableCell>
                <TableCell>Email</TableCell>
                <TableCell>Address</TableCell>
                <TableCell align="right">Linked items</TableCell>
                <TableCell />
              </TableRow>
            </TableHead>
            <TableBody>
              {vendors.data.map((vendor) => (
                <TableRow key={vendor.id} hover>
                  <TableCell>{vendor.vendor_name}</TableCell>
                  <TableCell>{vendor.contact_name ?? '—'}</TableCell>
                  <TableCell>{vendor.phone ?? '—'}</TableCell>
                  <TableCell>{vendor.email ?? '—'}</TableCell>
                  <TableCell>{vendor.address ?? '—'}</TableCell>
                  <TableCell align="right">{vendor.assigned_item_count}</TableCell>
                  <TableCell align="right">{renderEditButton(vendor)}</TableCell>
                </TableRow>
              ))}
              {vendors.data.length === 0 && <TableRow><TableCell colSpan={7} align="center">No vendors yet. Add one to link it to inventory items.</TableCell></TableRow>}
            </TableBody>
          </Table>
        </TableContainer>
      )}

      <Dialog open={dialogOpen} onClose={closeDialog} fullWidth maxWidth="sm">
        <Box component="form" onSubmit={handleSave}>
          <DialogTitle>{editingVendor ? 'Edit vendor' : 'Add vendor'}</DialogTitle>
          <DialogContent sx={{ display: 'grid', gap: 2, pt: '8px !important' }}>
            <TextField
              label="Vendor name"
              value={fields.vendor_name}
              onChange={(event) => setFields((current) => ({ ...current, vendor_name: event.target.value }))}
              required
              autoFocus
              inputProps={{ maxLength: 120 }}
            />
            <TextField
              label="Contact person (optional)"
              value={fields.contact_name ?? ''}
              onChange={(event) => setFields((current) => ({ ...current, contact_name: event.target.value }))}
              inputProps={{ maxLength: 120 }}
            />
            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 2 }}>
              <TextField
                label="Phone (optional)"
                value={fields.phone ?? ''}
                onChange={(event) => setFields((current) => ({ ...current, phone: event.target.value }))}
                inputProps={{ maxLength: 40 }}
              />
              <TextField
                label="Email (optional)"
                type="email"
                value={fields.email ?? ''}
                onChange={(event) => setFields((current) => ({ ...current, email: event.target.value }))}
                inputProps={{ maxLength: 254 }}
              />
            </Box>
            <TextField
              label="Address (optional)"
              value={fields.address ?? ''}
              onChange={(event) => setFields((current) => ({ ...current, address: event.target.value }))}
              multiline
              minRows={2}
              inputProps={{ maxLength: 500 }}
            />
          </DialogContent>
          <DialogActions sx={{ p: 2 }}>
            <Button onClick={closeDialog} disabled={saveVendor.isPending}>Cancel</Button>
            <Button type="submit" variant="contained" disabled={saveVendor.isPending}>
              {saveVendor.isPending ? 'Saving…' : editingVendor ? 'Save changes' : 'Create vendor'}
            </Button>
          </DialogActions>
        </Box>
      </Dialog>
    </Box>
  );
}
