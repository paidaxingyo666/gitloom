import { registerSlot } from '@/app/slots';
import { Balloons } from './Balloons';
import { NotificationsView } from './NotificationsView';

registerSlot('notificationsToolWindow', NotificationsView);
registerSlot('overlay', Balloons);
