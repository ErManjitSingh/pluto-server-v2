import mongoose from 'mongoose';

const unitTypeSchema = new mongoose.Schema({
  code: { type: String, required: true },
  name: { type: String, required: true },
  bhk: { type: Number, default: null },
  apartmentSqft: { type: Number, default: 0 },
  balconySqft: { type: Number, default: 0 },
  totalSqft: { type: Number, default: 0 },
  superSqft: { type: Number, default: 0 },
  price: { type: Number, default: null },
});

const mediaSchema = new mongoose.Schema({
  url: { type: String, required: true },
  label: { type: String, default: '' },
  kind: { type: String, default: 'view' },
});

const amenityGroupSchema = new mongoose.Schema({
  title: { type: String, required: true },
  text: { type: String, default: '' },
});

const nearbyPlaceSchema = new mongoose.Schema({
  name: { type: String, required: true },
  distanceKm: { type: Number, required: true },
});

const demandRealEstateSchema = new mongoose.Schema(
  {
    slug: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    pricePerSqft: { type: Number, default: null },
    location: { type: String, default: '' },
    tagline: { type: String, default: '' },
    summary: { type: String, default: '' },
    about: { type: [String], default: [] },
    status: { type: String, default: '' },
    readyInMonths: { type: Number, default: null },
    approvalAuthority: { type: String, default: '' },
    totalUnits: { type: Number, default: 0 },
    bhk: { type: Number, default: null },
    ownershipNote: { type: String, default: '' },
    floorPlanUrl: { type: String, default: '' },
    approvalDrawingUrl: { type: String, default: '' },
    units: { type: [unitTypeSchema], default: [] },
    media: { type: [mediaSchema], default: [] },
    amenityGroups: { type: [amenityGroupSchema], default: [] },
    nearby: { type: [nearbyPlaceSchema], default: [] },
  },
  { timestamps: true }
);

const enquirySchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    phone: { type: String, required: true },
    projectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'DemandRealEstate',
      required: true,
    },
    unitTypeId: { type: mongoose.Schema.Types.ObjectId, default: null },
    note: { type: String, default: '' },
  },
  { timestamps: true }
);

const DemandRealEstate = mongoose.model('DemandRealEstate', demandRealEstateSchema);
const DemandRealEstateEnquiry = mongoose.model('DemandRealEstateEnquiry', enquirySchema);

export { DemandRealEstateEnquiry };
export default DemandRealEstate;
