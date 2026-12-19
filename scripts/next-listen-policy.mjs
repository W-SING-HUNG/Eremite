// Parse the supported launcher options ourselves so Next cannot reinterpret a
// directory, abbreviation, duplicate port, or hostname as a different boundary.
export function listenOptions(command, args, environment = process.env) {
  let port = environment.PORT ?? '3000';
  let explicitPort = false;
  const forwarded = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '-H' || argument === '--hostname' || argument.startsWith('--hostname=') || argument.startsWith('-H=')) {
      const hostname = argument.includes('=') ? argument.slice(argument.indexOf('=') + 1) : args[++index];
      if (hostname !== '127.0.0.1') throw new Error('Eremite must listen on 127.0.0.1.');
    } else if (argument === '-p' || argument === '--port' || argument.startsWith('--port=') || /^-p\d/u.test(argument)) {
      if (explicitPort) throw new Error('Duplicate Eremite port.');
      explicitPort = true;
      port = argument.includes('=') ? argument.slice(argument.indexOf('=') + 1) : argument.startsWith('-p') && argument !== '-p' ? argument.slice(2) : args[++index];
    } else if (command === 'dev' && ['--turbo', '--turbopack', '--webpack', '--disable-source-maps', '--server-fast-refresh', '--no-server-fast-refresh'].includes(argument)) {
      forwarded.push(argument);
    } else if (command === 'start' && argument === '--keepAliveTimeout') {
      const timeout = args[++index];
      if (!/^\d+$/u.test(timeout ?? '')) throw new Error('Invalid keepAliveTimeout.');
      forwarded.push(argument, timeout);
    } else {
      throw new Error('Unsupported Eremite listener argument; hostname is fixed to 127.0.0.1.');
    }
  }
  if (!/^[1-9]\d{0,4}$/u.test(port ?? '') || Number(port) > 65535) throw new Error('Invalid Eremite port.');
  return { port: String(Number(port)), args: [command, ...forwarded, '--hostname', '127.0.0.1', '--port', String(Number(port))] };
}
