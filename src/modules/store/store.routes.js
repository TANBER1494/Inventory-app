import { Router } from 'express';
import { auth } from '../../shared/middlewares/auth.js';
import { validate } from '../../shared/middlewares/validate.js';
import * as storeController from './store.controller.js';
import {
  createStoreProductSchema,
  listStoreProductsSchema,
  storeProductIdParamSchema,
  syncMasterCatalogSchema,
  updateStoreProductSchema,
} from './store.validation.js';

const router = Router();

router.use(auth);

router.get('/sync-master/preview', storeController.previewMasterCatalogSync);
router.post(
  '/sync-master',
  validate(syncMasterCatalogSchema),
  storeController.syncMasterCatalog
);
router.get('/products', validate(listStoreProductsSchema), storeController.listStoreProducts);
router.post('/products', validate(createStoreProductSchema), storeController.createStoreProduct);
router.patch(
  '/products/:id',
  validate(updateStoreProductSchema),
  storeController.updateStoreProduct
);
router.delete(
  '/products/:id',
  validate(storeProductIdParamSchema),
  storeController.deleteStoreProduct
);

export default router;
