import { useEffect, useState } from 'react';
import { rpc } from '@/api/client';

export function useAppVersion() {
  const [version, setVersion] = useState('');
  useEffect(() => void rpc('app.info', {}).then((i) => setVersion(i.version), () => {}), []);
  return version;
}
