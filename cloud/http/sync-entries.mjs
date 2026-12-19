const read = operation => ({
  method: 'GET', path: '/api/sync/' + operation, identity: true, csrf: false, kind: 'sync', operation, fields: []
});
const write = (operation, fields, recent = false) => ({
  method: 'POST', path: '/api/sync/' + operation, identity: true, csrf: true, kind: 'sync', operation, fields, recent
});

export const syncEntries = [
  read('snapshot'), read('changes'), read('receipt'), read('devices'),
  write('device', ['deviceId', 'label'], true),
  write('revoke', ['deviceId'], true),
  write('command', ['epoch', 'deviceId', 'operationId', 'path', 'input']),
];
