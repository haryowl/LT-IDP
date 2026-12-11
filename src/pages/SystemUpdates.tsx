import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Divider,
  Paper,
  Stack,
  Typography,
} from '@mui/material';
import SystemUpdateAltIcon from '@mui/icons-material/SystemUpdateAlt';
import RefreshIcon from '@mui/icons-material/Refresh';
import api from '../api/client';

interface UpdateStatus {
  installDir: string;
  branch: string;
  headSha: string | null;
  headShort: string | null;
  remoteBranch: string;
  remoteSha: string | null;
  remoteShort: string | null;
  behindBy: number | null;
  aheadBy: number | null;
  dirty: boolean;
  dirtyFiles: string[];
  updateAvailable: boolean;
  updateInProgress: boolean;
  lastCheckAt: number;
  lastLogFile: string | null;
  message: string;
  platform: string;
}

const SystemUpdates: React.FC = () => {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [logContent, setLogContent] = useState('');
  const [logPath, setLogPath] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  const loadStatus = useCallback(async () => {
    const s = (await api.systemUpdates.status()) as UpdateStatus;
    setStatus(s);
    return s;
  }, []);

  const loadLog = useCallback(async () => {
    const r = await api.systemUpdates.log();
    setLogPath(r?.path ?? null);
    setLogContent(r?.content ?? '');
  }, []);

  useEffect(() => {
    (async () => {
      try {
        setLoading(true);
        await loadStatus();
        await loadLog();
      } catch (e: any) {
        setError(e?.message || 'Failed to load update status');
      } finally {
        setLoading(false);
      }
    })();
  }, [loadStatus, loadLog]);

  useEffect(() => {
    if (!status?.updateInProgress) return;
    const t = setInterval(() => {
      void loadStatus();
      void loadLog();
    }, 3000);
    return () => clearInterval(t);
  }, [status?.updateInProgress, loadStatus, loadLog]);

  const check = async () => {
    try {
      setChecking(true);
      setError('');
      setInfo('');
      const s = (await api.systemUpdates.check()) as UpdateStatus;
      setStatus(s);
      setInfo(s.message);
    } catch (e: any) {
      setError(e?.message || 'Check failed');
    } finally {
      setChecking(false);
    }
  };

  const apply = async () => {
    if (
      !window.confirm(
        'Update LT-IDP from origin/main now?\n\nThe app will pull, rebuild, and restart. The UI may disconnect for 1–3 minutes.'
      )
    ) {
      return;
    }
    try {
      setApplying(true);
      setError('');
      setInfo('');
      const r = await api.systemUpdates.apply({ branch: 'main' });
      if (!r?.started) {
        setError(r?.error || 'Failed to start update');
        return;
      }
      setInfo(
        'Update started in the background. This page may go offline while the service restarts. Wait 1–3 minutes, then hard-refresh (Ctrl+Shift+R).'
      );
      // Poll log while we can
      for (let i = 0; i < 5; i++) {
        await new Promise((res) => setTimeout(res, 2000));
        try {
          await loadStatus();
          await loadLog();
        } catch {
          break;
        }
      }
    } catch (e: any) {
      setError(e?.message || 'Apply failed');
    } finally {
      setApplying(false);
    }
  };

  if (loading) {
    return (
      <Box display="flex" justifyContent="center" p={4}>
        <CircularProgress />
      </Box>
    );
  }

  return (
    <Box>
      <Typography variant="h4" gutterBottom>
        System updates
      </Typography>
      <Typography variant="body2" color="text.secondary" paragraph>
        Check GitHub <code>main</code> and apply updates on this device (pull, build, restart). Same as running{' '}
        <code>./scripts/update-lt-idp.sh</code> on Linux or <code>.\scripts\update-lt-idp.ps1</code> on Windows.
        Admin only.
      </Typography>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>
          {error}
        </Alert>
      )}
      {info && (
        <Alert severity="info" sx={{ mb: 2 }} onClose={() => setInfo('')}>
          {info}
        </Alert>
      )}

      <Paper sx={{ p: 3, mb: 3 }}>
        <Typography variant="h6" gutterBottom>
          Current install
        </Typography>
        <Stack spacing={0.5} sx={{ mb: 2 }}>
          <Typography variant="body2">
            <strong>Directory:</strong> {status?.installDir}
          </Typography>
          <Typography variant="body2">
            <strong>Branch:</strong> {status?.branch}
          </Typography>
          <Typography variant="body2">
            <strong>Local commit:</strong> {status?.headShort || '—'}
          </Typography>
          <Typography variant="body2">
            <strong>Remote (origin/{status?.remoteBranch}):</strong> {status?.remoteShort || '— (check first)'}
          </Typography>
          <Typography variant="body2">
            <strong>Behind / ahead:</strong> {status?.behindBy ?? '—'} / {status?.aheadBy ?? '—'}
          </Typography>
          <Typography variant="body2">
            <strong>Working tree:</strong>{' '}
            {status?.dirty ? `dirty (${status.dirtyFiles.length} file(s))` : 'clean'}
          </Typography>
          <Typography variant="body2">
            <strong>Status:</strong> {status?.message}
          </Typography>
        </Stack>

        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
          <Button
            variant="outlined"
            startIcon={checking ? <CircularProgress size={18} /> : <RefreshIcon />}
            onClick={check}
            disabled={checking || applying || !!status?.updateInProgress}
          >
            Check for updates
          </Button>
          <Button
            variant="contained"
            color="primary"
            startIcon={applying || status?.updateInProgress ? <CircularProgress size={18} /> : <SystemUpdateAltIcon />}
            onClick={apply}
            disabled={
              checking || applying || !!status?.updateInProgress || status?.updateAvailable === false
            }
          >
            {status?.updateInProgress ? 'Update running…' : 'Update now'}
          </Button>
        </Stack>
        {status?.updateAvailable === false && !status?.updateInProgress && (
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
            Click <strong>Check for updates</strong> first. Update is enabled only when the device is behind{' '}
            <code>origin/main</code>.
          </Typography>
        )}
        {status?.dirty && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            Local file changes may block a fast-forward pull. The updater resets{' '}
            <code>ecosystem.config.cjs</code> / <code>package-lock.json</code> and stashes other
            local edits when needed.
            {status.dirtyFiles?.length > 0 && (
              <Box component="ul" sx={{ m: 0, pl: 2, mt: 1 }}>
                {status.dirtyFiles.map((f) => (
                  <li key={f}>
                    <code>{f}</code>
                  </li>
                ))}
              </Box>
            )}
          </Alert>
        )}
      </Paper>

      <Paper sx={{ p: 3 }}>
        <Typography variant="h6" gutterBottom>
          Latest update log
        </Typography>
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
          {logPath || 'No update log yet'}
        </Typography>
        <Divider sx={{ mb: 1 }} />
        <Box
          component="pre"
          sx={{
            m: 0,
            p: 1.5,
            maxHeight: 360,
            overflow: 'auto',
            bgcolor: 'grey.900',
            color: 'grey.100',
            borderRadius: 1,
            fontSize: 12,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
          }}
        >
          {logContent || '(empty)'}
        </Box>
        <Button size="small" sx={{ mt: 1 }} onClick={() => void loadLog()} startIcon={<RefreshIcon />}>
          Refresh log
        </Button>
      </Paper>
    </Box>
  );
};

export default SystemUpdates;
