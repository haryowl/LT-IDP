import React, { useEffect, useMemo, useState } from 'react';
import { Outlet, useNavigate, useLocation } from 'react-router-dom';
import {
  Box,
  Drawer,
  AppBar,
  Toolbar,
  List,
  Typography,
  Divider,
  ListItem,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  IconButton,
  Avatar,
  Menu,
  MenuItem,
  Collapse,
} from '@mui/material';
import {
  Dashboard as DashboardIcon,
  Memory as MemoryIcon,
  Router as RouterIcon,
  Hub as HubIcon,
  Publish as PublishIcon,
  NotificationsActive as NotificationsActiveIcon,
  MonitorHeart as MonitorIcon,
  History as HistoryIcon,
  CloudUpload as CloudUploadIcon,
  Menu as MenuIcon,
  Logout as LogoutIcon,
  Storage as StorageIcon,
  Settings as SettingsIcon,
  Terminal as TerminalIcon,
  Email as EmailIcon,
  WhatsApp as WhatsAppIcon,
  SystemUpdateAlt as SystemUpdateAltIcon,
  ExpandMore as ExpandMoreIcon,
  ExpandLess as ExpandLessIcon,
} from '@mui/icons-material';
import { useAuthStore, type UserRole } from '../store/authStore';
import api from '../api/client';

const drawerWidth = 260;
const OPEN_GROUPS_KEY = 'lt-idp.nav.openGroups';

type NavItem = {
  text: string;
  icon: React.ReactNode;
  path: string;
  roles?: UserRole[];
};

type NavGroup = {
  id: string;
  label: string;
  collapsible?: boolean;
  items: NavItem[];
};

const menuGroups: NavGroup[] = [
  {
    id: 'overview',
    label: 'Overview',
    collapsible: true,
    items: [{ text: 'Dashboard', icon: <DashboardIcon />, path: '/' }],
  },
  {
    id: 'devices',
    label: 'Devices',
    collapsible: true,
    items: [
      { text: 'Modbus Devices', icon: <MemoryIcon />, path: '/modbus' },
      { text: 'MQTT Devices', icon: <RouterIcon />, path: '/mqtt' },
      { text: 'MQTT Broker', icon: <StorageIcon />, path: '/mqtt-broker' },
    ],
  },
  {
    id: 'data-mappings',
    label: 'Data & Mappings',
    collapsible: true,
    items: [{ text: 'Parameter Mappings', icon: <HubIcon />, path: '/mappings' }],
  },
  {
    id: 'data-forward',
    label: 'Data Forward',
    collapsible: true,
    items: [
      { text: 'Publishers', icon: <PublishIcon />, path: '/publishers' },
      { text: 'SPARING', icon: <CloudUploadIcon />, path: '/sparing', roles: ['admin', 'guest'] },
      { text: 'TMAT (KLH)', icon: <CloudUploadIcon />, path: '/tmat', roles: ['admin', 'guest'] },
    ],
  },
  {
    id: 'alerts-rules',
    label: 'Alerts & Rules',
    collapsible: true,
    items: [
      { text: 'Threshold Rules', icon: <NotificationsActiveIcon />, path: '/threshold-rules' },
      { text: 'Advanced Rules', icon: <NotificationsActiveIcon />, path: '/advanced-rules' },
    ],
  },
  {
    id: 'monitoring-data',
    label: 'Monitoring & Data',
    collapsible: true,
    items: [
      { text: 'Monitoring', icon: <MonitorIcon />, path: '/monitoring' },
      { text: 'Historical Data', icon: <HistoryIcon />, path: '/historical' },
    ],
  },
  {
    id: 'notifications',
    label: 'Notifications',
    collapsible: true,
    items: [
      { text: 'Email notifications', icon: <EmailIcon />, path: '/email-notifications', roles: ['admin'] },
      { text: 'WhatsApp notifications', icon: <WhatsAppIcon />, path: '/whatsapp-notifications', roles: ['admin'] },
    ],
  },
  {
    id: 'system',
    label: 'System',
    collapsible: true,
    items: [
      { text: 'System updates', icon: <SystemUpdateAltIcon />, path: '/system-updates', roles: ['admin'] },
      { text: 'Log Terminal', icon: <TerminalIcon />, path: '/log-terminal' },
      { text: 'Settings', icon: <SettingsIcon />, path: '/settings' },
    ],
  },
];

function itemVisible(item: NavItem, role: UserRole | null): boolean {
  if (role === 'guest') return item.path === '/sparing' || item.path === '/tmat';
  return !item.roles || (!!role && item.roles.includes(role));
}

function readStoredOpenGroups(): Record<string, boolean> | null {
  try {
    const raw = localStorage.getItem(OPEN_GROUPS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const Layout: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { logout, username, role } = useAuthStore();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [anchorEl, setAnchorEl] = useState<null | HTMLElement>(null);

  const visibleGroups = useMemo(() => {
    return menuGroups
      .map((group) => ({
        ...group,
        items: group.items.filter((item) => itemVisible(item, role)),
      }))
      .filter((group) => group.items.length > 0);
  }, [role]);

  const defaultOpen = useMemo(() => {
    const map: Record<string, boolean> = {};
    for (const g of visibleGroups) map[g.id] = true;
    return map;
  }, [visibleGroups]);

  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() => {
    return readStoredOpenGroups() || {};
  });

  // Keep groups that contain the active route expanded.
  useEffect(() => {
    setOpenGroups((prev) => {
      const next = { ...defaultOpen, ...prev };
      for (const g of visibleGroups) {
        if (g.items.some((i) => i.path === location.pathname)) {
          next[g.id] = true;
        }
      }
      return next;
    });
  }, [location.pathname, visibleGroups, defaultOpen]);

  useEffect(() => {
    try {
      localStorage.setItem(OPEN_GROUPS_KEY, JSON.stringify(openGroups));
    } catch {
      /* ignore */
    }
  }, [openGroups]);

  useEffect(() => {
    if (role === 'guest' && location.pathname !== '/sparing' && location.pathname !== '/tmat') {
      navigate('/sparing');
    }
  }, [role, location.pathname, navigate]);

  const handleDrawerToggle = () => {
    setMobileOpen(!mobileOpen);
  };

  const handleMenuClick = (event: React.MouseEvent<HTMLElement>) => {
    setAnchorEl(event.currentTarget);
  };

  const handleMenuClose = () => {
    setAnchorEl(null);
  };

  const handleLogout = async () => {
    const token = useAuthStore.getState().token;
    if (token) {
      try {
        await api.auth.logout(token);
      } catch (_) {}
    }
    logout();
    navigate('/login');
  };

  const toggleGroup = (id: string) => {
    setOpenGroups((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const renderNavItem = (item: NavItem) => {
    const selected = location.pathname === item.path;
    return (
      <ListItem key={item.path} disablePadding sx={{ mb: 0.25 }}>
        <ListItemButton
          selected={selected}
          onClick={() => {
            navigate(item.path);
            setMobileOpen(false);
          }}
          aria-label={`Go to ${item.text}`}
          sx={{
            py: 0.7,
            px: 1.5,
            ml: 0.5,
            borderRadius: 2,
            transition: 'all 0.2s ease-in-out',
            '&.Mui-selected': {
              bgcolor: (theme) =>
                theme.palette.mode === 'light' ? 'rgba(63, 81, 181, 0.10)' : 'action.selected',
            },
          }}
        >
          <ListItemIcon
            sx={{
              minWidth: 34,
              color: selected ? 'primary.main' : 'text.secondary',
            }}
          >
            {item.icon}
          </ListItemIcon>
          <ListItemText
            primary={item.text}
            primaryTypographyProps={{
              fontSize: '0.85rem',
              fontWeight: selected ? 600 : 500,
              color: selected ? 'primary.main' : 'text.primary',
            }}
          />
        </ListItemButton>
      </ListItem>
    );
  };

  const drawer = (
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <Toolbar
        sx={{
          background: 'linear-gradient(135deg, #1a237e 0%, #534bae 100%)',
          color: 'white',
          minHeight: '52px !important',
          px: 2,
        }}
      >
        <Typography
          variant="h6"
          noWrap
          component="div"
          sx={{
            fontWeight: 700,
            fontSize: '1.05rem',
            letterSpacing: '0.5px',
          }}
        >
          LT IDP
        </Typography>
      </Toolbar>
      <Divider />
      <Box sx={{ flexGrow: 1, overflowY: 'auto', px: 1, py: 1.25 }}>
        {visibleGroups.map((group) => {
          const isOpen = openGroups[group.id] !== false;
          const collapsible = group.collapsible !== false;
          return (
            <Box key={group.id} sx={{ mb: 1 }}>
              <ListItemButton
                onClick={() => (collapsible ? toggleGroup(group.id) : undefined)}
                dense
                disableRipple={!collapsible}
                sx={{
                  py: 0.4,
                  px: 1.25,
                  borderRadius: 1.5,
                  cursor: collapsible ? 'pointer' : 'default',
                  '&:hover': {
                    bgcolor: collapsible ? 'action.hover' : 'transparent',
                  },
                }}
                aria-expanded={collapsible ? isOpen : undefined}
                aria-label={`${group.label} menu section`}
              >
                <ListItemText
                  primary={group.label}
                  primaryTypographyProps={{
                    variant: 'caption',
                    sx: {
                      fontSize: '0.68rem',
                      fontWeight: 700,
                      letterSpacing: '0.08em',
                      textTransform: 'uppercase',
                      color: 'text.secondary',
                    },
                  }}
                />
                {collapsible &&
                  (isOpen ? (
                    <ExpandLessIcon sx={{ fontSize: 18, color: 'text.disabled' }} />
                  ) : (
                    <ExpandMoreIcon sx={{ fontSize: 18, color: 'text.disabled' }} />
                  ))}
              </ListItemButton>
              <Collapse in={!collapsible || isOpen} timeout="auto" unmountOnExit={false}>
                <List dense disablePadding>
                  {group.items.map(renderNavItem)}
                </List>
              </Collapse>
            </Box>
          );
        })}
      </Box>
    </Box>
  );

  return (
    <Box sx={{ display: 'flex' }}>
      <AppBar
        position="fixed"
        elevation={0}
        sx={{
          width: { sm: `calc(100% - ${drawerWidth}px)` },
          ml: { sm: `${drawerWidth}px` },
          borderBottom: '1px solid',
          borderColor: 'divider',
        }}
      >
        <Toolbar sx={{ px: { xs: 1.5, sm: 2 }, minHeight: '52px !important' }}>
          <IconButton
            color="inherit"
            aria-label="Open navigation menu"
            edge="start"
            onClick={handleDrawerToggle}
            sx={{
              mr: 1,
              display: { sm: 'none' },
              color: 'text.primary',
            }}
          >
            <MenuIcon />
          </IconButton>
          <Typography
            variant="h6"
            noWrap
            component="div"
            sx={{
              flexGrow: 1,
              fontWeight: 600,
              fontSize: '1rem',
              color: 'text.primary',
            }}
          >
            Integrated Data Parser
          </Typography>
          <IconButton
            onClick={handleMenuClick}
            aria-label="Open user menu"
            sx={{
              p: 0.5,
              border: '2px solid',
              borderColor: 'divider',
              transition: 'all 0.2s ease-in-out',
              '&:hover': {
                borderColor: 'primary.main',
                transform: 'scale(1.05)',
              },
            }}
          >
            <Avatar
              sx={{
                width: 30,
                height: 30,
                bgcolor: 'primary.main',
                fontWeight: 600,
                fontSize: '0.8125rem',
              }}
            >
              {username?.charAt(0).toUpperCase() || 'U'}
            </Avatar>
          </IconButton>
          <Menu
            anchorEl={anchorEl}
            open={Boolean(anchorEl)}
            onClose={handleMenuClose}
            PaperProps={{
              elevation: 4,
              sx: {
                mt: 1.5,
                borderRadius: 2,
                minWidth: 180,
              },
            }}
          >
            <MenuItem
              onClick={handleLogout}
              sx={{
                py: 0.75,
                px: 1.5,
                '&:hover': {
                  backgroundColor: 'action.hover',
                },
              }}
            >
              <ListItemIcon>
                <LogoutIcon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary="Logout" />
            </MenuItem>
          </Menu>
        </Toolbar>
      </AppBar>
      <Box component="nav" sx={{ width: { sm: drawerWidth }, flexShrink: { sm: 0 } }}>
        <Drawer
          variant="temporary"
          open={mobileOpen}
          onClose={handleDrawerToggle}
          ModalProps={{
            keepMounted: true,
          }}
          sx={{
            display: { xs: 'block', sm: 'none' },
            '& .MuiDrawer-paper': { boxSizing: 'border-box', width: drawerWidth },
          }}
        >
          {drawer}
        </Drawer>
        <Drawer
          variant="permanent"
          sx={{
            display: { xs: 'none', sm: 'block' },
            '& .MuiDrawer-paper': { boxSizing: 'border-box', width: drawerWidth },
          }}
          open
        >
          {drawer}
        </Drawer>
      </Box>
      <Box
        component="main"
        sx={{
          flexGrow: 1,
          p: { xs: 1.5, sm: 2, md: 2.5 },
          width: { sm: `calc(100% - ${drawerWidth}px)` },
          backgroundColor: 'background.default',
          minHeight: '100vh',
        }}
      >
        <Toolbar sx={{ minHeight: '52px !important' }} />
        <Outlet />
      </Box>
    </Box>
  );
};

export default Layout;
