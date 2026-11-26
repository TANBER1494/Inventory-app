import { asyncHandler } from '../../shared/utils/asyncHandler.js';
import * as catalogService from './catalog.service.js';

export const createMasterProduct = asyncHandler(async (req, res) => {
  const product = await catalogService.createMasterProduct(req.body);
  res.status(201).json({
    success: true,
    data: product,
    message: 'Master product created successfully',
  });
});

export const updateMasterProduct = asyncHandler(async (req, res) => {
  const product = await catalogService.updateMasterProduct(req.params.id, req.body);
  res.status(200).json({
    success: true,
    data: product,
    message: 'Master product updated successfully',
  });
});

export const listMasterProducts = asyncHandler(async (req, res) => {
  const result = await catalogService.listMasterProducts(req.query);
  res.status(200).json({
    success: true,
    data: result,
    message: 'Master products fetched successfully',
  });
});
