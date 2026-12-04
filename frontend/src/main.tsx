import { createRoot } from 'react-dom/client';
import { SessionGate } from './components/SessionGate.tsx';
import './index.css';
import { registerNotificationWorker } from './useNotifications';

void registerNotificationWorker().catch(() => {});

createRoot(document.getElementById('root')!).render(<SessionGate />);
