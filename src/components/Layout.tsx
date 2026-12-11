import React, { useEffect, useState } from 'react';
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
} from '@mui/icons-material';
import { useAuthStore, type UserRole } from '../store/authStore';
import api from '../api/client';

const drawerWidth = 240;

type MenuItem = {
  text: string;
  icon: React.ReactNode;
  path: string;
  roles?: UserRole[];
};

const menuItems: MenuItem[] = [
  { text: 'Dashboard', icon: <DashboardIcon />, path: '/' },
  { text: 'Modbus Devices', icon: <MemoryIcon />, path: '/modbus' },
  { text: 'MQTT Devices', icon: <RouterIcon />, path: '/mqtt' },
  { text: 'MQTT Broker', icon: <StorageIcon />, path: '/mqtt-broker' },
  { text: 'Parameter Mappings', icon: <HubIcon />, path: '/mappings' },
  { text: 'Publishers', icon: <PublishIcon />, path: '/publishers' },
  { text: 'Threshold Rules', icon: <NotificationsActiveIcon />, path: '/threshold-rules' },
  { text: 'Advanced Rules', icon: <NotificationsActiveIcon />, path: '/advanced-rules' },
  { text: 'Monitoring', icon: <MonitorIcon />, path: '/monitoring' },
  { text: 'Historical Data', icon: <HistoryIcon />, path: '/historical' },
  { text: 'SPARING', icon: <CloudUploadIcon />, path: '/sparing', roles: ['admin', 'guest'] },
  { text: 'TMAT (KLH)', icon: <CloudUploadIcon />, path: '/tmat', roles: ['admin', 'guest'] },
  { text: 'Email notifications', icon: <EmailIcon />, path: '/email-notifications', roles: ['admin'] },
  { text: 'WhatsApp notifications', icon: <WhatsAppIcon />, path: '/whatsapp-notifications', roles: ['admin'] },
  { text: 'System updates', icon: <SystemUpdateAltIcon />, path: '/system-updates', roles: ['admin'] },
  { text: 'Log Terminal', icon: <TerminalIcon />, path: '/log-terminal' },
  { text: 'Settings', icon: <SettingsIcon />, path: '/settings' },
];

const Layout: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { logout, username, role } = useAuthStore();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [anchorEl, setAnchorEl] = useState<null | HTMLElement>(null);

  const visibleMenuItems = menuItems.filter((item) => {
    if (role === 'guest') return item.path === '/sparing' || item.path === '/tmat';
    return !item.roles || (role && item.roles.includes(role));
  });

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
      <List sx={{ flexGrow: 1, px: 1, py: 1.25 }}>
        {visibleMenuItems.map((item) => (
          <ListItem key={item.text} disablePadding sx={{ mb: 0.25 }}>
            <ListItemButton
              selected={location.pathname === item.path}
              onClick={() => {
                navigate(item.path);
                setMobileOpen(false);
              }}
              aria-label={`Go to ${item.text}`}
              sx={{
                py: 0.75,
                px: 1.5,
                borderRadius: 2,
                transition: 'all 0.2s ease-in-out',
              }}
            >
              <ListItemIcon
                sx={{
                  minWidth: 34,
                  color: location.pathname === item.path ? 'primary.main' : 'text.secondary',
                }}
              >
                {item.icon}
              </ListItemIcon>
              <ListItemText
                primary={item.text}
                primaryTypographyProps={{
                  fontSize: '0.85rem',
                  fontWeight: location.pathname === item.path ? 600 : 500,
                }}
              />
            </ListItemButton>
          </ListItem>
        ))}
      </List>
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
      <Box
        component="nav"
        sx={{ width: { sm: drawerWidth }, flexShrink: { sm: 0 } }}
      >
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