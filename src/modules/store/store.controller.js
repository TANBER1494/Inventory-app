import { asyncHandler } from '../../shared/utils/asyncHandler.js';
import * as storeService from './store.service.js';

export const previewMasterCatalogSync = asyncHandler(async (req, res) => {
  const result = await storeService.previewMasterCatalogSync(req.user.id);
  res.status(200).json({
    success: true,
    data: result,
    message: 'Master catalog sync preview fetched successfully',
  });
});

export const syncMasterCatalog = asyncHandler(async (req, res) => {
  const result = await storeService.syncMasterCatalog(req.user.id, req.body);
  res.status(200).json({
    success: true,
    data: result,
    message: 'Master catalog synced successfully',
  });
});

export const listStoreProducts = asyncHandler(async (req, res) => {
  const result = await storeService.listStoreProducts(req.user.id, req.query);
  res.status(200).json({
    success: true,
    data: result,
    message: 'Store products fetched successfully',
  });
});

export const createStoreProduct = asyncHandler(async (req, res) => {
  const product = await storeService.createStoreProduct(req.user.id, req.body, {
    userRole: req.user.role,
  });
  res.status(201).json({
    success: true,
    data: product,
    message: 'Store product created successfully',
  });
});

export const updateStoreProduct = asyncHandler(async (req, res) => {
  const product = await storeService.updateStoreProduct(req.user.id, req.params.id, req.body);
  res.status(200).json({
    success: true,
    data: product,
    message: 'Store product updated successfully',
  });
});

export const deleteStoreProduct = asyncHandler(async (req, res) => {
  const product = await storeService.deleteStoreProduct(req.user.id, req.params.id);
  res.status(200).json({
    success: true,
    data: product,
    message: 'Store product deleted successfully',
  });
});
