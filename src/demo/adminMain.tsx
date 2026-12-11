import { createRoot } from 'react-dom/client';
import '../index.css';
import '../styles/tokens.css';
import { AdminDemo } from './AdminDemo';

createRoot(document.getElementById('root')!).render(<AdminDemo />);
