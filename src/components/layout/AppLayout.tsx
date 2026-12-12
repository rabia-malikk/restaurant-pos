import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { Alert, AppBar, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Menu, MenuItem, Paper, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Toolbar, Typography, useMediaQuery, useTheme } from '@mui/material';
import LogoutIcon from '@mui/icons-material/Logout';
import MenuIcon from '@mui/icons-material/Menu';
import PeopleAltIcon from '@mui/icons-material/PeopleAlt';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { shiftsApi } from '@/api/shifts';
import { useNotify } from '@/context/NotifyContext';
import { errorMessage } from '@/lib/errors';
import { useAuthStore } from '@/store/authStore';
import { usePosStore } from '@/store/posStore';
import { ordersApi } from '@/api/orders';
import { useSocket } from '@/hooks/useSocket';
import { inventoryApi } from '@/api/inventory';
import { formatMoney } from '@/lib/format';
import type { InventorySummary } from '@/types';

const navButtonSx = {
  color: 'inherit',
  '&.active': { bgcolor: 'rgba(255,255,255,0.16)' },
} as const;

export default function AppLayout() {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down('md'));
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const navigate = useNavigate();
  const notify = useNotify();
  const queryClient = useQueryClient();
  useSocket();
  const [startDialogOpen, setStartDialogOpen] = useState(false);
  const [endDialogOpen, setEndDialogOpen] = useState(false);
  const [navAnchor, setNavAnchor] = useState<HTMLElement | null>(null);
  const [now, setNow] = useState(Date.now());
  const shiftQueryKey = ['shifts', 'me', user?.id] as const;
  const shiftQuery = useQuery({
    queryKey: shiftQueryKey,
    queryFn: shiftsApi.current,
    enabled: Boolean(user),
    refetchInterval: 30_000,
  });
  const activeShift = shiftQuery.data?.active_shift ?? null;
  const inventorySummaryQuery = useQuery({
    queryKey: ['inventory', 'summary'],
    queryFn: inventoryApi.summary,
    enabled: endDialogOpen && Boolean(user),
  });

  const startShiftMutation = useMutation({
    mutationFn: shiftsApi.start,
    onSuccess: async (status) => {
      queryClient.setQueryData(shiftQueryKey, status);
      await queryClient.invalidateQueries({ queryKey: ['shifts', 'me'] });
      setStartDialogOpen(false);
      notify('Shift started.', 'success');
    },
    onError: (error) => notify(errorMessage(error), 'error'),
  });

  const endShiftMutation = useMutation({
    mutationFn: shiftsApi.end,
    onSuccess: async ({ ended }) => {
      await queryClient.invalidateQueries({ queryKey: ['shifts', 'me'] });
      setEndDialogOpen(false);
      notify(user?.role === 'admin' ? `Shift ended for ${ended} user(s).` : 'Shift ended.', 'success');
    },
    onError: (error) => notify(errorMessage(error), 'error'),
  });

  useEffect(() => {
    if (!user || !shiftQuery.data || shiftQuery.isError) return;
    if (activeShift) {
      setStartDialogOpen(false);
      return;
    }
    const key = `hawt-pos-shift-prompt:${user.id}:${shiftQuery.data.business_date}`;
    if (window.localStorage.getItem(key) !== 'shown') {
      window.localStorage.setItem(key, 'shown');
      setStartDialogOpen(true);
    }
  }, [activeShift, shiftQuery.data, shiftQuery.isError, user]);

  useEffect(() => {
    if (!activeShift) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [activeShift]);

  const handleLogout = async () => {
    // Release any order still open on this screen before leaving.
    const open = usePosStore.getState().order;
    if (open) await ordersApi.release(open.id).catch(() => undefined);
    usePosStore.getState().reset();
    await logout();
    navigate('/login', { replace: true });
  };

  if (!user) return null;

  return (
    <Box sx={{ height: '100dvh', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <AppBar position="static" color="primary" elevation={0}>
        <Toolbar sx={{ gap: 1, px: { xs: 1, sm: 2 }, py: { xs: 0.5, sm: 0 }, minHeight: { xs: 56, sm: 64 }, flexWrap: 'wrap' }}>
          <Box
            component="img"
            src="/hawt.png"
            alt="Restaurant logo"
            sx={{ width: { xs: 36, sm: 42 }, height: { xs: 36, sm: 42 }, objectFit: 'contain', mr: { xs: 0, sm: 0.5 }, flexShrink: 0 }}
          />
          <Typography variant="h6" component="div" sx={{ mr: 2, display: { xs: 'none', lg: 'block' } }}>
            Serving Heat. Powering Business.
          </Typography>

          <Box sx={{ flex: 1, display: { xs: 'none', md: 'flex' }, overflowX: 'auto', gap: 0.25, '&::-webkit-scrollbar': { display: 'none' } }}>
          <Button component={NavLink} to="/pos" sx={navButtonSx}>
            POS
          </Button>
          {user.role === 'admin' ? (
            <>
              <Button component={NavLink} to="/admin" end sx={navButtonSx}>
                Dashboard
              </Button>
              <Button component={NavLink} to="/admin/orders" sx={navButtonSx}>
                Orders
              </Button>
              <Button component={NavLink} to="/admin/menu" sx={navButtonSx}>
                Menu
              </Button>
              <Button component={NavLink} to="/admin/inventory" sx={navButtonSx}>
                Inventory
              </Button>
              <Button component={NavLink} to="/admin/vendors" sx={navButtonSx}>
                Vendors
              </Button>
              <Button component={NavLink} to="/admin/kitchen" sx={navButtonSx}>
                Kitchen
              </Button>
              <Button component={NavLink} to="/admin/users" sx={navButtonSx} startIcon={<PeopleAltIcon />}>
                Users
              </Button>
            </>
          ) : (
            <>
              {user.features.includes('orders') && (
                <Button component={NavLink} to="/admin/orders" sx={navButtonSx}>
                  Orders
                </Button>
              )}
              {user.features.includes('menu') && (
                <Button component={NavLink} to="/admin/menu" sx={navButtonSx}>
                  Menu
                </Button>
              )}
              {user.features.includes('kitchen') && (
                <Button component={NavLink} to="/admin/kitchen" sx={navButtonSx}>
                  Kitchen
                </Button>
              )}
            </>
          )}
          </Box>

          <IconButton
            color="inherit"
            aria-label="Open navigation menu"
            aria-controls={navAnchor ? 'mobile-navigation-menu' : undefined}
            aria-haspopup="true"
            aria-expanded={navAnchor ? 'true' : undefined}
            onClick={(event) => setNavAnchor(event.currentTarget)}
            sx={{ display: { xs: 'inline-flex', md: 'none' }, ml: 'auto' }}
          >
            <MenuIcon />
          </IconButton>
          <Menu
            id="mobile-navigation-menu"
            anchorEl={navAnchor}
            open={Boolean(navAnchor)}
            onClose={() => setNavAnchor(null)}
            slotProps={{ list: { 'aria-label': 'Main navigation' } }}
          >
            <MenuItem component={NavLink} to="/pos" onClick={() => setNavAnchor(null)}>POS</MenuItem>
            {user.role === 'admin' ? (
              <>
                <MenuItem component={NavLink} to="/admin" onClick={() => setNavAnchor(null)}>Dashboard</MenuItem>
                <MenuItem component={NavLink} to="/admin/orders" onClick={() => setNavAnchor(null)}>Orders</MenuItem>
                <MenuItem component={NavLink} to="/admin/menu" onClick={() => setNavAnchor(null)}>Menu</MenuItem>
                <MenuItem component={NavLink} to="/admin/inventory" onClick={() => setNavAnchor(null)}>Inventory</MenuItem>
                <MenuItem component={NavLink} to="/admin/vendors" onClick={() => setNavAnchor(null)}>Vendors</MenuItem>
                <MenuItem component={NavLink} to="/admin/kitchen" onClick={() => setNavAnchor(null)}>Kitchen</MenuItem>
                <MenuItem component={NavLink} to="/admin/users" onClick={() => setNavAnchor(null)}>Users</MenuItem>
              </>
            ) : (
              <>
                {user.features.includes('orders') && <MenuItem component={NavLink} to="/admin/orders" onClick={() => setNavAnchor(null)}>Orders</MenuItem>}
                {user.features.includes('menu') && <MenuItem component={NavLink} to="/admin/menu" onClick={() => setNavAnchor(null)}>Menu</MenuItem>}
                {user.features.includes('kitchen') && <MenuItem component={NavLink} to="/admin/kitchen" onClick={() => setNavAnchor(null)}>Kitchen</MenuItem>}
              </>
            )}
          </Menu>

          <Chip
            label={`${user.name} (${user.role === 'admin' ? 'Admin' : 'Staff'})`}
            size={isMobile ? 'small' : 'medium'}
            sx={{ display: { xs: 'none', sm: 'flex' }, maxWidth: 180, bgcolor: 'rgba(255,255,255,0.16)', color: 'inherit', '& .MuiChip-label': { overflow: 'hidden', textOverflow: 'ellipsis' } }}
          />
          {activeShift && (
            <Chip
              label={formatShiftElapsed(activeShift.started_at, now)}
              size="small"
              aria-label="Time spent on shift"
              sx={{ bgcolor: 'rgba(255,255,255,0.16)', color: 'inherit' }}
            />
          )}
          <Button
            color="inherit"
            variant="outlined"
            size={isMobile ? 'small' : 'medium'}
            disabled={shiftQuery.isLoading || startShiftMutation.isPending || endShiftMutation.isPending}
            onClick={() => {
              if (!activeShift) {
                startShiftMutation.mutate();
                return;
              }
              setEndDialogOpen(true);
            }}
          >
            {activeShift ? (isMobile ? 'End' : 'End shift') : (isMobile ? 'Start' : 'Start shift')}
          </Button>
          <Button color="inherit" size={isMobile ? 'small' : 'medium'} startIcon={<LogoutIcon />} onClick={handleLogout} sx={{ minWidth: { xs: 40, sm: 'auto' } }}>
            <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>Sign out</Box>
          </Button>
        </Toolbar>
      </AppBar>

      {shiftQuery.isError && (
        <Alert severity="error">{errorMessage(shiftQuery.error)}</Alert>
      )}
      <Box component="main" sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        <Outlet />
      </Box>
      <Box
        component="footer"
        sx={{ py: 1, px: 2, textAlign: 'center', bgcolor: 'background.paper', borderTop: 1, borderColor: 'divider' }}
      >
        <Typography variant="caption" color="text.secondary">
          © {new Date().getFullYear()} HAWT POS. All rights reserved. · Made with ❤️ by Rabia Malik
        </Typography>
      </Box>

      <Dialog open={startDialogOpen} onClose={() => setStartDialogOpen(false)} aria-labelledby="start-shift-title">
        <DialogTitle id="start-shift-title">Start your shift?</DialogTitle>
        <DialogContent>
          <Typography>
            Start your shift before creating or processing orders. Any active shift ends automatically at 5:00 AM
            {shiftQuery.data?.timezone ? ` (${shiftQuery.data.timezone})` : ''}.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setStartDialogOpen(false)}>Not now</Button>
          <Button
            variant="contained"
            onClick={() => startShiftMutation.mutate()}
            disabled={startShiftMutation.isPending}
          >
            Start shift
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={endDialogOpen}
        onClose={() => !endShiftMutation.isPending && setEndDialogOpen(false)}
        fullWidth
        maxWidth="md"
        aria-labelledby="end-shift-title"
      >
        <DialogTitle id="end-shift-title">End shift and review inventory</DialogTitle>
        <DialogContent sx={{ display: 'grid', gap: 2 }}>
          {user.role === 'admin' && (
            <Alert severity="warning">Ending your shift will end every active user shift.</Alert>
          )}
          {inventorySummaryQuery.isLoading ? (
            <Box sx={{ display: 'grid', placeItems: 'center', p: 3 }}><Typography>Loading stock report…</Typography></Box>
          ) : inventorySummaryQuery.isError || !inventorySummaryQuery.data ? (
            <Alert severity="error">
              Could not load the stock report. {inventorySummaryQuery.error ? errorMessage(inventorySummaryQuery.error) : ''}
            </Alert>
          ) : (
            <ShiftInventoryReport summary={inventorySummaryQuery.data} onExport={() => {
              exportInventorySummary(inventorySummaryQuery.data).catch((error: unknown) =>
                notify(errorMessage(error), 'error'),
              );
            }} />
          )}
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button onClick={() => setEndDialogOpen(false)} disabled={endShiftMutation.isPending}>Cancel</Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => endShiftMutation.mutate()}
            disabled={endShiftMutation.isPending || shiftQuery.isLoading}
          >
            {endShiftMutation.isPending ? 'Ending…' : 'End shift'}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}

function ShiftInventoryReport({ summary, onExport }: { summary: InventorySummary; onExport: () => void }) {
  return (
    <>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', sm: 'repeat(4, 1fr)' }, gap: 1 }}>
        <ReportStat label="Stock items" value={summary.total_items} />
        <ReportStat label="Low stock" value={summary.low_stock_count} />
        <ReportStat label="Recipe mappings" value={summary.recipe_count} />
        <ReportStat label="Stock value" value={formatMoney(summary.total_value)} />
      </Box>
      <Box sx={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 1 }}>
        <Typography variant="h6">Stock report</Typography>
        <Button variant="outlined" onClick={onExport}>Export / save image</Button>
      </Box>
      <TableContainer component={Paper} variant="outlined" sx={{ maxHeight: 360 }}>
        <Table size="small" stickyHeader>
          <TableHead>
            <TableRow>
              <TableCell>Item</TableCell>
              <TableCell align="right">On hand</TableCell>
              <TableCell align="right">Minimum</TableCell>
              <TableCell align="right">Value</TableCell>
              <TableCell>Status</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {summary.items.map((item) => {
              const isLow = item.quantity <= item.minimum_quantity;
              return (
                <TableRow key={item.id} sx={isLow ? { bgcolor: 'error.light' } : undefined}>
                  <TableCell>{item.item_name}</TableCell>
                  <TableCell align="right">{item.quantity.toFixed(3)} {item.unit}</TableCell>
                  <TableCell align="right">{item.minimum_quantity.toFixed(3)} {item.unit}</TableCell>
                  <TableCell align="right">{formatMoney(item.stock_value)}</TableCell>
                  <TableCell>{isLow ? 'Low' : 'In stock'}</TableCell>
                </TableRow>
              );
            })}
            {summary.items.length === 0 && (
              <TableRow><TableCell colSpan={5}>No inventory items recorded.</TableCell></TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>
    </>
  );
}

function ReportStat({ label, value }: { label: string; value: string | number }) {
  return (
    <Paper variant="outlined" sx={{ p: 1.5 }}>
      <Typography variant="caption" color="text.secondary">{label}</Typography>
      <Typography variant="h6">{value}</Typography>
    </Paper>
  );
}

async function exportInventorySummary(summary: InventorySummary) {
  const rowHeight = 38;
  const width = 1200;
  const height = 220 + summary.items.length * rowHeight;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not create an image for the inventory report.');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  context.fillStyle = '#18262B';
  context.font = 'bold 28px sans-serif';
  context.fillText('HAWT POS - Shift inventory report', 40, 48);
  context.font = '16px sans-serif';
  context.fillText(new Date().toLocaleString(), 40, 78);
  context.fillText(
    `Items: ${summary.total_items}   Low stock: ${summary.low_stock_count}   Recipe mappings: ${summary.recipe_count}   Stock value: ${formatMoney(summary.total_value)}`,
    40,
    116,
  );
  const columns = [40, 460, 690, 900, 1080];
  context.font = 'bold 16px sans-serif';
  ['Ingredient', 'On hand', 'Minimum', 'Value', 'Status'].forEach((label, index) =>
    context.fillText(label, columns[index], 164),
  );
  context.font = '15px sans-serif';
  summary.items.forEach((item, index) => {
    const y = 198 + index * rowHeight;
    const low = item.quantity <= item.minimum_quantity;
    if (low) {
      context.fillStyle = '#FDE8E7';
      context.fillRect(28, y - 25, width - 56, rowHeight);
    }
    context.fillStyle = low ? '#9D1C17' : '#18262B';
    context.fillText(item.item_name.slice(0, 48), columns[0], y);
    context.fillText(`${item.quantity.toFixed(3)} ${item.unit}`, columns[1], y);
    context.fillText(`${item.minimum_quantity.toFixed(3)} ${item.unit}`, columns[2], y);
    context.fillText(formatMoney(item.stock_value), columns[3], y);
    context.fillText(low ? 'LOW STOCK' : 'In stock', columns[4], y);
  });
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error('Could not export the inventory report image.'));
    }, 'image/png');
  });
  const filename = `inventory-shift-report-${new Date().toISOString().slice(0, 10)}.png`;
  const file = new File([blob], filename, { type: 'image/png' });
  if (navigator.share && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Inventory shift report' });
      return;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      if (!(error instanceof DOMException && error.name === 'NotAllowedError')) throw error;
    }
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatShiftElapsed(startedAt: string, now: number): string {
  const started = new Date(startedAt).getTime();
  if (!Number.isFinite(started)) return 'Time unavailable';
  const totalMinutes = Math.max(0, Math.floor((now - started) / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  return `${hours}h ${String(totalMinutes % 60).padStart(2, '0')}m`;
}
