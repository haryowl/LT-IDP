import React, { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  Collapse,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormControlLabel,
  IconButton,
  Link,
  MenuItem,
  Paper,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
  ListItemText,
} from '@mui/material';
import api from '../api/client';
import {
  Add as AddIcon,
  Edit as EditIcon,
  Delete as DeleteIcon,
  Help as HelpIcon,
  PlayArrow as PlayArrowIcon,
} from '@mui/icons-material';
import {
  evaluateTransformExpression,
  parseTransformSampleInput,
} from '../utils/transformExpression';

/** Value = stored `dataType`; label + description shown in the Data Type dropdown */
const DATA_TYPE_OPTIONS: { value: string; label: string; description: string }[] = [
  {
    value: 'int16',
    label: 'int16 (signed 16-bit integer)',
    description: 'Whole numbers, typical Modbus register width. Range about −32,768 … 32,767.',
  },
  {
    value: 'int32',
    label: 'int32 (signed 32-bit integer)',
    description: 'Whole numbers with a large signed range.',
  },
  {
    value: 'uint16',
    label: 'uint16 (unsigned 16-bit integer)',
    description: 'Whole numbers 0 … 65,535; common for Modbus.',
  },
  {
    value: 'uint32',
    label: 'uint32 (unsigned 32-bit integer)',
    description: 'Large positive whole numbers.',
  },
  {
    value: 'float32',
    label: 'float32 (single-precision decimal)',
    description: 'Fractional values; typical default for sensors and analogs.',
  },
  {
    value: 'float64',
    label: 'float64 (double-precision decimal)',
    description: 'Fractional values with higher precision.',
  },
  {
    value: 'number',
    label: 'number (generic numeric)',
    description: 'Any numeric value; input is converted with JavaScript Number().',
  },
  {
    value: 'boolean',
    label: 'boolean',
    description: 'Logical true / false.',
  },
  {
    value: 'string',
    label: 'string',
    description: 'Text.',
  },
  {
    value: 'timestamp',
    label: 'timestamp',
    description: 'Date/time string; set input/output format and timezone below.',
  },
];

interface ParameterMapping {
  id: string;
  name: string;
  parameterId?: string;
  description?: string;
  sourceType: 'modbus' | 'mqtt' | 'system';
  sourceDeviceId: string;
  registerId?: string;
  topic?: string;
  jsonPath?: string;
  mappedName: string;
  unit?: string;
  dataType: string;
  inputFormat?: string;
  inputTimezone?: string;
  outputFormat?: string;
  outputTimezone?: string;
  transformExpression?: string;
  storeHistory: boolean;
  createdAt: number;
  updatedAt: number;
}

const ParameterMappings: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const [mappings, setMappings] = useState<ParameterMapping[]>([]);
  const [modbusDevices, setModbusDevices] = useState<any[]>([]);
  const [mqttDevices, setMqttDevices] = useState<any[]>([]);
  const [modbusRegisters, setModbusRegisters] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<ParameterMapping | null>(null);
  const [error, setError] = useState('');

  const [formData, setFormData] = useState({
    name: '',
    parameterId: '',
    description: '',
    sourceType: 'modbus' as 'modbus' | 'mqtt' | 'system',
    sourceDeviceId: '',
    registerId: '',
    topic: '',
    jsonPath: '',
    mappedName: '',
    unit: '',
    dataType: 'float32',
    inputFormat: 'ISO8601',
    inputTimezone: 'UTC+0',
    outputFormat: 'ISO8601',
    outputTimezone: 'UTC+0',
    transformExpression: '',
    storeHistory: true,
  });
  
  const [showTransformHelp, setShowTransformHelp] = useState(false);
  const [showJsonPathHelp, setShowJsonPathHelp] = useState(false);
  const [transformTestInput, setTransformTestInput] = useState('100');
  const [transformTestLastPositive, setTransformTestLastPositive] = useState('');
  const [transformTestResult, setTransformTestResult] = useState<
    null | { ok: true; result: unknown } | { ok: false; error: string }
  >(null);
  /** IDs must match `SYSTEM_TELEMETRY_SOURCE_IDS` in electron/services/transmissionTelemetry.ts */
  const systemSources = useMemo(
    () => [
      {
        id: 'system-timestamp',
        label: 'Current time (updates every second)',
        description: 'Unix time or formatted clock; choose Data type “timestamp” and formats below.',
      },
      {
        id: 'system-clientId',
        label: 'This app’s Client ID',
        description: 'Same ID as in Settings; use Data type “string”.',
      },
      {
        id: 'system-cpu-temp-c',
        label: 'Device temperature — CPU (°C)',
        description: 'CPU/SoC temperature in Celsius when available (Linux sysfs preferred). Data type: number.',
      },
      {
        id: 'system-sparing-success-count',
        label: 'SPARING — success send count',
        description: 'Total successful SPARING API sends since app start. Data type: number (generic numeric) or uint32.',
      },
      {
        id: 'system-sparing-fail-count',
        label: 'SPARING — failed send count',
        description: 'Total failed SPARING sends since app start. Data type: number.',
      },
      {
        id: 'system-sparing-queue-depth',
        label: 'SPARING — pending retry queue size',
        description: 'Number of rows waiting in the SPARING retry queue (live from database). Data type: number.',
      },
      {
        id: 'system-sparing-response-status',
        label: 'SPARING — last API response status',
        description:
          'KLHK response field `status` from the latest send (1 = true, 0 = false). Updates after each SPARING API call. Data type: number or boolean.',
      },
      {
        id: 'system-sparing-response-desc',
        label: 'SPARING — last API response description',
        description:
          'KLHK `desc` field only (empty on success when null). For the full Response text from Send Logs, use “last API response (full)” below. Data type: string. Store History defaults OFF (text is large).',
      },
      {
        id: 'system-sparing-response-raw',
        label: 'SPARING — last API response (full)',
        description:
          'Full response body as shown in SPARING Send Logs (e.g. {"status":true,"desc":null} or network error text). Data type: string. Store History defaults OFF to avoid filling the database.',
      },
      {
        id: 'system-sparing-last-send-duration-ms',
        label: 'SPARING — last send duration (ms)',
        description: 'Round-trip time of the latest SPARING API request in milliseconds. Data type: number.',
      },
      {
        id: 'system-sparing-last-response-at',
        label: 'SPARING — last response time',
        description:
          'Unix timestamp (ms) when the latest SPARING API response was received. Data type: timestamp or number.',
      },
      {
        id: 'system-mqtt-success-count',
        label: 'MQTT publisher — successful publishes',
        description: 'Total successful MQTT publish operations (all publishers) since app start. Data type: number.',
      },
      {
        id: 'system-mqtt-fail-count',
        label: 'MQTT publisher — failed publishes',
        description: 'Total failed MQTT publish attempts since app start. Data type: number.',
      },
      {
        id: 'system-http-success-count',
        label: 'HTTP publisher — successful requests',
        description: 'Total successful HTTP publisher requests (all publishers) since app start. Data type: number.',
      },
      {
        id: 'system-http-fail-count',
        label: 'HTTP publisher — failed requests',
        description: 'Total failed HTTP publisher requests since app start. Data type: number.',
      },
      {
        id: 'system-gnss-latitude',
        label: 'GNSS — latitude (deg)',
        description: 'Latitude in decimal degrees from the USB GNSS receiver. Data type: number.',
      },
      {
        id: 'system-gnss-longitude',
        label: 'GNSS — longitude (deg)',
        description: 'Longitude in decimal degrees from the USB GNSS receiver. Data type: number.',
      },
      {
        id: 'system-gnss-altitude-m',
        label: 'GNSS — altitude (m)',
        description: 'Altitude above mean sea level (meters). Data type: number.',
      },
      {
        id: 'system-gnss-speed-kmh',
        label: 'GNSS — speed (km/h)',
        description: 'Speed over ground (km/h). Data type: number.',
      },
      {
        id: 'system-gnss-satellites',
        label: 'GNSS — satellites used',
        description: 'Number of satellites used in the fix. Data type: number.',
      },
      {
        id: 'system-gnss-fix-quality',
        label: 'GNSS — fix quality',
        description: 'GGA fix quality (0 = invalid, 1 = GPS, 2 = DGPS, ...). Data type: number.',
      },
      {
        id: 'system-gnss-fix-valid',
        label: 'GNSS — fix valid',
        description: 'Boolean indicating if the current fix is valid. Data type: boolean.',
      },
      {
        id: 'system-gnss-last-fix-age-ms',
        label: 'GNSS — last fix age (ms)',
        description: 'Milliseconds since the last NMEA sentence that updated the fix. Data type: number.',
      },
      {
        id: 'system-gnss-course-deg',
        label: 'GNSS — course / COG (deg)',
        description: 'Course over ground in degrees (0–360) from RMC track when available. Data type: number.',
      },
      {
        id: 'system-gnss-bearing-deg',
        label: 'GNSS — movement bearing (deg)',
        description: 'Bearing in degrees (0–360) from the previous accepted position to the current fix (trip odometer path). Data type: number.',
      },
      {
        id: 'system-gnss-trip-distance-m',
        label: 'GNSS — trip distance (m)',
        description:
          'Accumulated distance in meters along accepted fixes (optionally only when speed ≥ GNSS “Min speed for trip”); reset from Settings or POST /api/gnss/reset-trip-distance. Data type: number.',
      },
    ],
    []
  );
  const [timestampFormats, setTimestampFormats] = useState<string[]>([]);
  const [timezones, setTimezones] = useState<string[]>([]);

  useEffect(() => {
    loadMappings();
    loadDevices();
  }, []);

  useEffect(() => {
    setTimestampFormats([
      'UNIX_MS',
      'ISO8601',
      'YYYY-MM-DD HH:mm:ss',
      'DD/MM/YYYY HH:mm:ss',
      'MM/DD/YYYY HH:mm:ss',
      'YYYY-MM-DD',
      'HH:mm:ss',
    ]);

    const tzList: string[] = [];
    for (let offset = -12; offset <= 14; offset++) {
      const sign = offset >= 0 ? '+' : '-';
      const abs = Math.abs(offset);
      tzList.push(`UTC${sign}${abs.toString().padStart(2, '0')}`);
    }
    setTimezones(tzList);
  }, []);

  useEffect(() => {
    if (formData.sourceType === 'modbus' && formData.sourceDeviceId) {
      loadRegisters(formData.sourceDeviceId);
    }
  }, [formData.sourceDeviceId, formData.sourceType]);

  // Pre-fill form when navigating from MQTT Discovered topics (Create mapping)
  useEffect(() => {
    const state = location.state as { suggestedTopic?: string; suggestedSourceDeviceId?: string } | null;
    if (state?.suggestedTopic && state?.suggestedSourceDeviceId) {
      setEditing(null);
      setFormData((prev) => ({
        ...prev,
        sourceType: 'mqtt',
        sourceDeviceId: state.suggestedSourceDeviceId,
        topic: state.suggestedTopic,
        name: prev.name || state.suggestedTopic.replace(/\//g, '_').slice(0, 40) || 'mqtt_mapping',
      }));
      setOpen(true);
      setError('');
      navigate(location.pathname, { replace: true, state: {} });
    }
  }, [location.state, location.pathname, navigate]);

  const loadMappings = async () => {
    try {
      const data = await api.mappings?.list();
      setMappings(Array.isArray(data) ? data : []);
      const systemMapping = Array.isArray(data)
        ? data.find(
            (m: any) =>
              m.sourceType === 'system' &&
              (m.sourceDeviceId === 'system-timestamp' || m.name?.toLowerCase().includes('timestamp'))
          )
        : undefined;
      if (systemMapping) {
        setFormData((prev) => ({
          ...prev,
          inputFormat: systemMapping.inputFormat || prev.inputFormat,
          inputTimezone: systemMapping.inputTimezone || prev.inputTimezone,
          outputFormat: systemMapping.outputFormat || prev.outputFormat,
          outputTimezone: systemMapping.outputTimezone || prev.outputTimezone,
        }));
      }
    } catch (err: any) {
      setError(err.message || 'Failed to load mappings');
    }
  };

  const loadDevices = async () => {
    try {
      const [modbus, mqtt] = await Promise.all([
        api.modbus?.devices?.list() || Promise.resolve([]),
        api.mqtt?.devices?.list() || Promise.resolve([]),
      ]);
      setModbusDevices(Array.isArray(modbus) ? modbus : []);
      setMqttDevices(Array.isArray(mqtt) ? mqtt : []);
    } catch (err) {
      console.error('Failed to load devices:', err);
    }
  };

  const loadRegisters = async (deviceId: string) => {
    try {
      const registers = await api.modbus?.registers?.list(deviceId);
      setModbusRegisters(Array.isArray(registers) ? registers : []);
    } catch (err) {
      console.error('Failed to load registers:', err);
    }
  };

  const handleOpen = (mapping?: ParameterMapping) => {
    if (mapping) {
      setEditing(mapping);
      setFormData({
        name: mapping.name,
        parameterId: mapping.parameterId || '',
        description: mapping.description || '',
        sourceType: mapping.sourceType,
        sourceDeviceId:
          mapping.sourceType === 'system'
            ? mapping.sourceDeviceId || 'system-timestamp'
            : mapping.sourceDeviceId,
        registerId: mapping.registerId || '',
        topic: mapping.topic || '',
        jsonPath: mapping.jsonPath || '',
        mappedName: mapping.mappedName,
        unit: mapping.unit || '',
        dataType: mapping.dataType,
        inputFormat: mapping.inputFormat || 'ISO8601',
        inputTimezone: mapping.inputTimezone || 'UTC+0',
        outputFormat: mapping.outputFormat || 'ISO8601',
        outputTimezone: mapping.outputTimezone || 'UTC+0',
        transformExpression: mapping.transformExpression || '',
        storeHistory: mapping.storeHistory,
      });
    } else {
      setEditing(null);
      setFormData({
        name: '',
        parameterId: '',
        description: '',
        sourceType: 'modbus',
        sourceDeviceId: '',
        registerId: '',
        topic: '',
        jsonPath: '',
        mappedName: '',
        unit: '',
        dataType: 'float32',
        inputFormat: 'ISO8601',
        inputTimezone: 'UTC+0',
        outputFormat: 'ISO8601',
        outputTimezone: 'UTC+0',
        transformExpression: '',
        storeHistory: true,
      });
    }
    setTransformTestInput('100');
    setTransformTestLastPositive('');
    setTransformTestResult(null);
    setOpen(true);
    setError('');
  };

  const handleClose = () => {
    setOpen(false);
    setEditing(null);
    setTransformTestResult(null);
  };

  const handleTestTransform = () => {
    const value = parseTransformSampleInput(transformTestInput);
    const lastPositiveRaw = transformTestLastPositive.trim();
    const lastPositive =
      lastPositiveRaw === '' ? undefined : Number(lastPositiveRaw);
    if (lastPositiveRaw !== '' && !Number.isFinite(lastPositive)) {
      setTransformTestResult({
        ok: false,
        error: 'lastPositive must be a number (or leave blank).',
      });
      return;
    }
    setTransformTestResult(
      evaluateTransformExpression(formData.transformExpression, {
        value,
        lastPositive,
      })
    );
  };

  const handleSubmit = async () => {
    try {
      setError('');
      if (editing) {
        await api.mappings?.update(editing.id, formData);
      } else {
        await api.mappings?.create(formData);
      }
      await loadMappings();
      handleClose();
    } catch (err: any) {
      setError(err.message || 'Failed to save mapping');
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm('Are you sure you want to delete this mapping?')) return;

    try {
      await api.mappings?.delete(id);
      await loadMappings();
    } catch (err: any) {
      setError(err.message || 'Failed to delete mapping');
    }
  };

  return (
    <Box>
      <Box display="flex" justifyContent="space-between" alignItems="center" mb={3}>
        <Typography variant="h4">Parameter Mappings</Typography>
        <Button variant="contained" startIcon={<AddIcon />} onClick={() => handleOpen()}>
          Add Mapping
        </Button>
      </Box>

      {error && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError('')}>
          {error}
        </Alert>
      )}

      <TableContainer component={Paper}>
        <Table>
          <TableHead>
            <TableRow>
              <TableCell>Name</TableCell>
              <TableCell>Source Type</TableCell>
              <TableCell>Device</TableCell>
              <TableCell>Mapped Name</TableCell>
              <TableCell>Unit</TableCell>
              <TableCell>Store History</TableCell>
              <TableCell align="right">Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {mappings.map((mapping) => {
              const device =
                mapping.sourceType === 'modbus'
                  ? modbusDevices.find((d) => d.id === mapping.sourceDeviceId)
                  : mqttDevices.find((d) => d.id === mapping.sourceDeviceId);

              return (
                <TableRow key={mapping.id}>
                  <TableCell>{mapping.name}</TableCell>
                  <TableCell>{mapping.sourceType.toUpperCase()}</TableCell>
                  <TableCell>{device?.name || '-'}</TableCell>
                  <TableCell>{mapping.mappedName}</TableCell>
                  <TableCell>{mapping.unit || '-'}</TableCell>
                  <TableCell>{mapping.storeHistory ? 'Yes' : 'No'}</TableCell>
                  <TableCell align="right">
                    <IconButton size="small" onClick={() => handleOpen(mapping)} aria-label={`Edit mapping ${mapping.name}`}>
                      <EditIcon />
                    </IconButton>
                    <IconButton size="small" onClick={() => handleDelete(mapping.id)} color="error" aria-label={`Delete mapping ${mapping.name}`}>
                      <DeleteIcon />
                    </IconButton>
                  </TableCell>
                </TableRow>
              );
            })}
            {mappings.length === 0 && (
              <TableRow>
                <TableCell colSpan={7} align="center">
                  No mappings found. Click "Add Mapping" to create one.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>

      <Dialog open={open} onClose={handleClose} maxWidth="md" fullWidth>
        <DialogTitle>{editing ? 'Edit Mapping' : 'Add Parameter Mapping'}</DialogTitle>
        <DialogContent>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 2 }}>
            <TextField
              label="Name"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              fullWidth
              required
            />
            <TextField
              label="Source Type"
              select
              value={formData.sourceType}
              onChange={(e) => {
                const newSource = e.target.value as 'modbus' | 'mqtt' | 'system';
                setFormData({
                  ...formData,
                  sourceType: newSource,
                  sourceDeviceId:
                    newSource === 'system' ? (formData.sourceDeviceId || 'system-timestamp') : '',
                  registerId: '',
                  topic: '',
                });
              }}
              fullWidth
            >
              <MenuItem value="modbus">Modbus</MenuItem>
              <MenuItem value="mqtt">MQTT</MenuItem>
              <MenuItem value="system">System</MenuItem>
            </TextField>
            {formData.sourceType === 'system' && (
              <TextField
                label="System source"
                select
                value={formData.sourceDeviceId || 'system-timestamp'}
                onChange={(e) => {
                  const id = e.target.value;
                  let dataType: string | undefined;
                  let storeHistory = formData.storeHistory;
                  if (id === 'system-sparing-response-desc' || id === 'system-sparing-response-raw') {
                    dataType = 'string';
                    // Large KLHK strings must not flood historical_data (seen growing to 10GB+).
                    storeHistory = false;
                  } else if (id === 'system-sparing-last-response-at') {
                    dataType = 'timestamp';
                  } else if (
                    id.startsWith('system-sparing-') ||
                    id.startsWith('system-mqtt-') ||
                    id.startsWith('system-http-')
                  ) {
                    dataType = 'number';
                  }
                  setFormData((prev) => ({
                    ...prev,
                    sourceDeviceId: id,
                    storeHistory,
                    ...(dataType ? { dataType } : {}),
                  }));
                }}
                fullWidth
                helperText="Built-in values from this application (not from Modbus or MQTT). Counters reset on app restart; SPARING response fields update after each KLHK API send. Full/desc response sources default Store History OFF to protect disk."
              >
                {systemSources.map((source) => (
                  <MenuItem key={source.id} value={source.id} sx={{ alignItems: 'flex-start', py: 1 }}>
                    <ListItemText primary={source.label} secondary={source.description} />
                  </MenuItem>
                ))}
              </TextField>
            )}

            {formData.sourceType === 'modbus' && (
              <>
                <TextField
                  label="Device"
                  select
                  value={formData.sourceDeviceId}
                  onChange={(e) => setFormData({ ...formData, sourceDeviceId: e.target.value })}
                  fullWidth
                >
                  {modbusDevices.map((device) => (
                    <MenuItem key={device.id} value={device.id}>
                      {device.name}
                    </MenuItem>
                  ))}
                </TextField>
                {formData.sourceDeviceId && (
                  <TextField
                    label="Register"
                    select
                    value={formData.registerId}
                    onChange={(e) => setFormData({ ...formData, registerId: e.target.value })}
                    fullWidth
                  >
                    {modbusRegisters.map((register) => (
                      <MenuItem key={register.id} value={register.id}>
                        {register.name} (FC{register.functionCode}, Addr: {register.address})
                      </MenuItem>
                    ))}
                  </TextField>
                )}
              </>
            )}

            {formData.sourceType === 'mqtt' && (
              <>
                <TextField
                  label="Device"
                  select
                  value={formData.sourceDeviceId}
                  onChange={(e) => setFormData({ ...formData, sourceDeviceId: e.target.value })}
                  fullWidth
                >
                  {mqttDevices.map((device) => (
                    <MenuItem key={device.id} value={device.id}>
                      {device.name}
                    </MenuItem>
                  ))}
                </TextField>
                <TextField
                  label="Topic"
                  value={formData.topic}
                  onChange={(e) => setFormData({ ...formData, topic: e.target.value })}
                  fullWidth
                />
                <Box>
                  <Box display="flex" alignItems="center" gap={1} mb={1}>
                    <TextField
                      label="JSON Path"
                      value={formData.jsonPath}
                      onChange={(e) => setFormData({ ...formData, jsonPath: e.target.value })}
                      fullWidth
                      placeholder="e.g. value, data.temperature"
                      helperText="Leave empty to use the full message as value. Use dot notation to extract nested fields."
                    />
                    <IconButton
                      onClick={() => setShowJsonPathHelp(!showJsonPathHelp)}
                      size="small"
                      aria-label="JSON Path help"
                    >
                      <HelpIcon />
                    </IconButton>
                  </Box>
                  <Collapse in={showJsonPathHelp}>
                    <Alert severity="info" sx={{ mb: 2 }}>
                      <Typography variant="body2" gutterBottom>
                        <strong>JSON Path (dot notation) examples:</strong>
                      </Typography>
                      <Typography variant="body2" component="div">
                        <ul style={{ margin: 0, paddingLeft: 20 }}>
                          <li><strong>Root field:</strong> <code>value</code> for <code>{"{ \"value\": 42 }"}</code></li>
                          <li><strong>Nested:</strong> <code>data.temperature</code> for <code>{"{ \"data\": { \"temperature\": 25.5 } }"}</code></li>
                          <li><strong>Deep:</strong> <code>sensors.temp</code> for <code>{"{ \"sensors\": { \"temp\": 22 } }"}</code></li>
                          <li><strong>Leave empty</strong> if the MQTT payload is a plain number or string</li>
                        </ul>
                      </Typography>
                      <Typography variant="body2" sx={{ mt: 1 }}>
                        Use dot-separated keys to navigate nested JSON. Arrays are not supported; use a nested object key.
                      </Typography>
                    </Alert>
                  </Collapse>
                </Box>
              </>
            )}

            <TextField
              label="Mapped Name"
              value={formData.mappedName}
              onChange={(e) => setFormData({ ...formData, mappedName: e.target.value })}
              fullWidth
              required
            />
            <TextField
              label="Data type"
              select
              value={formData.dataType}
              onChange={(e) => setFormData({ ...formData, dataType: e.target.value })}
              fullWidth
              helperText="What kind of value this parameter holds. Use integer types for typical Modbus counts; float for analogs; timestamp for clocks. Use “Transform” below to scale or convert."
            >
              {!DATA_TYPE_OPTIONS.some((o) => o.value === formData.dataType) && formData.dataType ? (
                <MenuItem value={formData.dataType} sx={{ alignItems: 'flex-start', py: 1 }}>
                  <ListItemText
                    primary={`${formData.dataType} (saved in database)`}
                    secondary="This value is not in the standard list. You can keep it or pick a standard type above."
                  />
                </MenuItem>
              ) : null}
              {DATA_TYPE_OPTIONS.map((opt) => (
                <MenuItem key={opt.value} value={opt.value} sx={{ alignItems: 'flex-start', py: 1 }}>
                  <ListItemText primary={opt.label} secondary={opt.description} />
                </MenuItem>
              ))}
            </TextField>
            <TextField
              label="Unit"
              value={formData.unit}
              onChange={(e) => setFormData({ ...formData, unit: e.target.value })}
              fullWidth
            />
            <TextField
              label="Description"
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              fullWidth
              multiline
              rows={3}
            />
            
            <Box>
              <Box display="flex" alignItems="flex-start" gap={1} mb={1}>
                <TextField
                  label="Transform Expression (Custom Calculation/Formula)"
                  value={formData.transformExpression}
                  onChange={(e) => {
                    setFormData({ ...formData, transformExpression: e.target.value });
                    setTransformTestResult(null);
                  }}
                  fullWidth
                  multiline
                  minRows={2}
                  maxRows={12}
                  placeholder="e.g., value * 1.8 + 32"
                  helperText="JavaScript expression to transform the value. Use 'value' for the input value. Click Test formula to compile/run with a sample input."
                />
                <IconButton
                  onClick={() => setShowTransformHelp(!showTransformHelp)}
                  size="small"
                  sx={{ mt: 1 }}
                >
                  <HelpIcon />
                </IconButton>
              </Box>

              <Box
                display="flex"
                flexWrap="wrap"
                alignItems="flex-start"
                gap={1}
                mb={1}
              >
                <TextField
                  label="Sample value"
                  value={transformTestInput}
                  onChange={(e) => {
                    setTransformTestInput(e.target.value);
                    setTransformTestResult(null);
                  }}
                  size="small"
                  sx={{ minWidth: 140, flex: '1 1 120px' }}
                  placeholder="e.g. 100 or -5"
                  helperText="Input passed as value"
                />
                <TextField
                  label="Sample lastPositive"
                  value={transformTestLastPositive}
                  onChange={(e) => {
                    setTransformTestLastPositive(e.target.value);
                    setTransformTestResult(null);
                  }}
                  size="small"
                  sx={{ minWidth: 140, flex: '1 1 120px' }}
                  placeholder="optional"
                  helperText="Leave blank for undefined"
                />
                <Button
                  variant="outlined"
                  size="small"
                  startIcon={<PlayArrowIcon />}
                  onClick={handleTestTransform}
                  disabled={!formData.transformExpression.trim()}
                  sx={{ mt: 0.5 }}
                >
                  Test formula
                </Button>
              </Box>

              {transformTestResult && (
                <Alert
                  severity={transformTestResult.ok ? 'success' : 'error'}
                  sx={{ mb: 1 }}
                  onClose={() => setTransformTestResult(null)}
                >
                  {transformTestResult.ok ? (
                    <>
                      <strong>OK - result:</strong>{' '}
                      <code>
                        {(() => {
                          try {
                            return JSON.stringify(transformTestResult.result);
                          } catch {
                            return String(transformTestResult.result);
                          }
                        })()}
                      </code>
                      <Typography variant="caption" display="block" sx={{ mt: 0.5 }}>
                        Syntax and runtime check passed for this sample. Live mapping
                        behavior may still differ if the formula uses process state
                        (e.g. globalThis) accumulated over many ticks.
                      </Typography>
                    </>
                  ) : (
                    <>
                      <strong>Formula error:</strong> {transformTestResult.error}
                    </>
                  )}
                </Alert>
              )}
              
              <Collapse in={showTransformHelp}>
                <Alert severity="info" sx={{ mb: 2 }}>
                  <Typography variant="body2" gutterBottom>
                    <strong>Basic examples:</strong>
                  </Typography>
                  <Typography variant="body2" component="div">
                    <ul style={{ margin: 0, paddingLeft: 20 }}>
                      <li>
                        <strong>Scale:</strong> <code>value * 10</code>
                      </li>
                      <li>
                        <strong>Offset:</strong> <code>value + 100</code>
                      </li>
                      <li>
                        <strong>Temperature (°C → °F):</strong> <code>value * 1.8 + 32</code>
                      </li>
                      <li>
                        <strong>Round 2 decimals:</strong> <code>Math.round(value * 100) / 100</code>
                      </li>
                      <li>
                        <strong>Absolute value:</strong> <code>Math.abs(value)</code>
                      </li>
                      <li>
                        <strong>Square root:</strong> <code>Math.sqrt(value)</code>
                      </li>
                      <li>
                        <strong>Power:</strong> <code>Math.pow(value, 2)</code>
                      </li>
                      <li>
                        <strong>Logarithm:</strong> <code>Math.log(value)</code>
                      </li>
                    </ul>
                  </Typography>

                  <Typography variant="body2" gutterBottom sx={{ mt: 2 }}>
                    <strong>If-style logic (expressions only — no bare &quot;if&quot; statement; the field is one expression):</strong>
                  </Typography>
                  <Typography variant="body2" component="div">
                    <ul style={{ margin: 0, paddingLeft: 20 }}>
                      <li>
                        <strong>If / else (ternary):</strong>{' '}
                        <code>value &gt; 0 ? value : 0</code> — use the value only when positive, otherwise 0
                      </li>
                      <li>
                        <strong>Clamp between min and max:</strong>{' '}
                        <code>value &lt; 0 ? 0 : value &gt; 100 ? 100 : value</code>
                      </li>
                      <li>
                        <strong>Else-if chain (nested ternary):</strong>{' '}
                        <code>value === 0 ? &apos;Off&apos; : value === 1 ? &apos;On&apos; : &apos;Other&apos;</code> (string
                        mapping type)
                      </li>
                      <li>
                        <strong>Default when nullish:</strong> <code>value == null ? 0 : value</code> or{' '}
                        <code>value ?? 0</code>
                      </li>
                      <li>
                        <strong>Multi-step with real <code>if</code> (IIFE):</strong>{' '}
                        <code>
                          (function (v) {'{'} if (v &lt; 0) return 0; if (v &gt; 100) return 100; return v; {'}'})(value)
                        </code>
                      </li>
                      <li>
                        <strong>Hold last good raw when current raw is zero</strong> (uses <code>lastPositive</code>, see
                        below): <code>value &gt; 0 ? value : (lastPositive ?? 0)</code>
                      </li>
                      <li>
                        <strong>Same, only treat exact <code>0</code> as hold; pass negatives through:</strong>{' '}
                        <code>value &gt; 0 ? value : value === 0 ? (lastPositive ?? 0) : value</code>
                      </li>
                    </ul>
                  </Typography>

                  <Typography variant="body2" gutterBottom sx={{ mt: 2 }}>
                    <strong>
                      <code>lastPositive</code> — stateful &quot;last raw &gt; 0&quot; for this mapping
                    </strong>
                  </Typography>
                  <Typography variant="body2" component="div" sx={{ mt: 0.5 }}>
                    After each successful update, the app remembers the last raw <code>value</code> with{' '}
                    <code>Number(value) &gt; 0</code>. Use it in the expression as <code>lastPositive</code> (
                    <code>undefined</code> until the first such sample). Cleared when the mapping row is removed from the
                    DB on reload.
                  </Typography>

                  <Typography variant="body2" sx={{ mt: 1 }}>
                    <strong>Available variables:</strong> <code>value</code> (input before transform),{' '}
                    <code>lastPositive</code>, <code>Math</code>, <code>Number</code>, <code>String</code>,{' '}
                    <code>Boolean</code>, <code>Date</code>. No <code>console</code> or other globals.
                  </Typography>
                </Alert>
              </Collapse>
            </Box>

            {formData.dataType === 'timestamp' && (
              <Box>
                <Typography variant="subtitle2" gutterBottom>
                  Timestamp Format Configuration:
                </Typography>
                <Autocomplete
                  options={timestampFormats}
                  freeSolo
                  value={formData.inputFormat}
                  onChange={(_, newValue) =>
                    setFormData({ ...formData, inputFormat: newValue || '' })
                  }
                  onInputChange={(_, newValue) =>
                    setFormData({ ...formData, inputFormat: newValue })
                  }
                  renderInput={(params) => (
                    <TextField
                      {...params}
                      label="Input Format"
                      helperText="Format of the input timestamp"
                      sx={{ mb: 2 }}
                    />
                  )}
                />
                <Autocomplete
                  options={timezones}
                  freeSolo
                  value={formData.inputTimezone}
                  onChange={(_, newValue) =>
                    setFormData({ ...formData, inputTimezone: newValue || '' })
                  }
                  onInputChange={(_, newValue) =>
                    setFormData({ ...formData, inputTimezone: newValue })
                  }
                  renderInput={(params) => (
                    <TextField
                      {...params}
                      label="Input Timezone"
                      helperText="Timezone of the input timestamp"
                      sx={{ mb: 2 }}
                    />
                  )}
                />
                <Autocomplete
                  options={timestampFormats}
                  freeSolo
                  value={formData.outputFormat}
                  onChange={(_, newValue) =>
                    setFormData({ ...formData, outputFormat: newValue || '' })
                  }
                  onInputChange={(_, newValue) =>
                    setFormData({ ...formData, outputFormat: newValue })
                  }
                  renderInput={(params) => (
                    <TextField
                      {...params}
                      label="Output Format"
                      helperText="Desired output format"
                      sx={{ mb: 2 }}
                    />
                  )}
                />
                <Autocomplete
                  options={timezones}
                  freeSolo
                  value={formData.outputTimezone}
                  onChange={(_, newValue) =>
                    setFormData({ ...formData, outputTimezone: newValue || '' })
                  }
                  onInputChange={(_, newValue) =>
                    setFormData({ ...formData, outputTimezone: newValue })
                  }
                  renderInput={(params) => (
                    <TextField
                      {...params}
                      label="Output Timezone"
                      helperText="Timezone for the output timestamp"
                    />
                  )}
                />
              </Box>
            )}

            <FormControlLabel
              control={
                <Switch
                  checked={formData.storeHistory}
                  onChange={(e) =>
                    setFormData({ ...formData, storeHistory: e.target.checked })
                  }
                />
              }
              label={
                formData.sourceType === 'system' &&
                (formData.sourceDeviceId === 'system-sparing-response-desc' ||
                  formData.sourceDeviceId === 'system-sparing-response-raw')
                  ? 'Store History (not recommended — large text; leave OFF)'
                  : 'Store History'
              }
            />
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={handleClose}>Cancel</Button>
          <Button onClick={handleSubmit} variant="contained">
            {editing ? 'Update' : 'Create'}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};

export const systemTimestampDefaults = {
  inputFormat: 'ISO8601',
  inputTimezone: 'UTC+0',
  outputFormat: 'ISO8601',
  outputTimezone: 'UTC+0',
};

export default ParameterMappings;