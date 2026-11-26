import {Router} from 'express';
import {requireAuth} from '../middleware/authMiddleware.js';
import {requireActiveWorkspace} from '../middleware/workspaceDataMiddleware.js';
import {createContentController} from '../controllers/contentController.js';
export default function createContentRoutes(jwtConfig){const r=Router(),c=createContentController();r.use(requireAuth(jwtConfig),requireActiveWorkspace);r.get('/drafts',c.drafts.list);r.post('/drafts',c.drafts.create);r.get('/drafts/:id',c.drafts.get);r.patch('/drafts/:id',c.drafts.update);r.delete('/drafts/:id',c.drafts.remove);r.post('/drafts/:id/duplicate',c.drafts.duplicate);r.get('/calendar',c.calendar.list);r.post('/calendar',c.calendar.create);r.patch('/calendar/:id',c.calendar.update);r.delete('/calendar/:id',c.calendar.remove);return r;}
