const assert = require("node:assert/strict");
const { after, test } = require("node:test");
const mongoose = require("mongoose");
const { Writable } = require("node:stream");
const {
  createMarketplaceProperty,
  updateMarketplaceProperty,
} = require("../controllers/propertyController");
const cloudinary = require("../configs/cloudinary");
const Property = require("../models/property");
const Listing = require("../models/listing");
after(require("./helpers/mockNotificationTransactions")());

const response = () => ({
  statusCode: 200,
  body: undefined,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test("marketplace creation persists the selected primary image", async () => {
  const originals = {
    createProperty: Property.create,
    createListing: Listing.create,
    uploadImage: cloudinary.uploader.upload_stream,
  };
  let createdProperty;
  let uploadedImageIndex = 0;
  Property.create = async ([document]) => {
    createdProperty = {
      ...document,
      _id: new mongoose.Types.ObjectId(),
      toObject() {
        return { ...this };
      },
      toJSON() {
        return { ...this };
      },
    };
    return [createdProperty];
  };
  Listing.create = async ([document]) => [{
    ...document,
    _id: new mongoose.Types.ObjectId(),
    toJSON() {
      return { ...this };
    },
  }];
  cloudinary.uploader.upload_stream = (_options, callback) => {
    const imageIndex = uploadedImageIndex++;
    const stream = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    stream.on("finish", () =>
      callback(null, {
        secure_url: `https://images.example/${imageIndex}.jpg`,
        public_id: `estate/image-${imageIndex}`,
      }),
    );
    return stream;
  };

  try {
    const res = response();
    await createMarketplaceProperty(
      {
        user: { userId: "owner-user-id" },
        files: [{ buffer: Buffer.from("first") }, { buffer: Buffer.from("second") }],
        body: {
          payload: JSON.stringify({
            name: "Property",
            description: "Description",
            address: "Address",
            city: "Kampala",
            country: "Uganda",
            primaryImageIndex: 1,
            images: [
              { title: "First", uploadIndex: 0 },
              { title: "Second", uploadIndex: 1 },
            ],
            listing: { purpose: "rent", price: 100, currency: "UGX" },
          }),
        },
      },
      res,
    );

    assert.equal(res.statusCode, 201);
    assert.equal(createdProperty.primaryImagePublicId, "estate/image-1");
    assert.equal(
      res.body.property.primaryImagePublicId,
      "estate/image-1",
    );
  } finally {
    Property.create = originals.createProperty;
    Listing.create = originals.createListing;
    cloudinary.uploader.upload_stream = originals.uploadImage;
  }
});

test("marketplace update persists full profile fields and clears a nullable service fee", async () => {
  const originals = {
    findOwnedProperty: Property.findOne,
    findPropertyById: Property.findById,
    findListing: Listing.findOne,
    updateListing: Listing.findOneAndUpdate,
  };
  const propertyId = new mongoose.Types.ObjectId();
  const listingId = new mongoose.Types.ObjectId();
  const property = {
    _id: propertyId,
    name: "Old name",
    primaryImagePublicId: "old-primary",
    images: [],
    units: [],
    save: async () => {},
    toJSON() {
      return {
        _id: this._id,
        name: this.name,
        primaryImagePublicId: this.primaryImagePublicId,
        images: this.images,
        units: this.units,
        policies: this.policies,
        specifications: this.specifications,
        listings: [{ _id: listingId, serviceFee: null }],
      };
    },
  };
  let propertyLookupFilter;
  let listingUpdate;
  Property.findOne = (filter) => {
    propertyLookupFilter = filter;
    return Promise.resolve(property);
  };
  Property.findById = () => {
    return { populate: async () => property };
  };
  Listing.findOne = async () => ({ _id: listingId });
  Listing.findOneAndUpdate = async (_filter, update) => {
    listingUpdate = update;
    return { _id: listingId, ...update.$set };
  };

  try {
    const res = response();
    await updateMarketplaceProperty(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: "owner-user-id" },
        files: [],
        body: {
          payload: JSON.stringify({
            listingId: listingId.toString(),
            primaryImageIndex: 1,
            listing: {
              purpose: "rent",
              price: 250000,
              currency: "UGX",
              billingPeriod: "monthly",
              serviceFee: null,
              negotiable: true,
              availableFrom: null,
            },
            name: "Updated name",
            address: "New address",
            city: "Kampala",
            country: "Uganda",
            category: "residential",
            estate: "Central",
            propertyType: "apartment",
            description: "Updated description",
            location: { lat: 0.3, lng: 32.6 },
            images: [
              {
                title: "Front",
                url: "https://images.example/front.jpg",
                publicId: "estate/front",
              },
              {
                title: "Main",
                url: "https://images.example/main.jpg",
                publicId: "estate/main",
              },
            ],
            features: ["Balcony"],
            specifications: [{ title: "Bedrooms", value: "3" }],
            policies: {
              pets: { allowed: true, details: "Small pets" },
              parking: { allowed: true, details: "One space" },
              lease: "12 months",
              other: [{ title: "Quiet hours", body: "After 10 PM" }],
            },
            units: [
              {
                unitNumber: "A1",
                unitType: "Apartment",
                isAvailable: true,
                images: [{ title: "Unit", url: "https://images.example/unit.jpg" }],
              },
            ],
          }),
        },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.deepEqual(propertyLookupFilter, {
      _id: propertyId.toString(),
      ownerId: "owner-user-id",
    });
    assert.equal(property.name, "Updated name");
    assert.equal(property.address, "New address");
    assert.equal(property.location.lng, 32.6);
    assert.equal(property.images[1].url, "https://images.example/main.jpg");
    assert.equal(property.primaryImagePublicId, "estate/main");
    assert.equal(property.specifications[0].value, "3");
    assert.equal(property.policies.other[0].title, "Quiet hours");
    assert.equal(property.units[0].images[0].url, "https://images.example/unit.jpg");
    assert.equal(property.units_available, 1);
    assert.equal(property.serviceFee, null);
    assert.equal(listingUpdate.$set.serviceFee, null);
  } finally {
    Property.findOne = originals.findOwnedProperty;
    Property.findById = originals.findPropertyById;
    Listing.findOne = originals.findListing;
    Listing.findOneAndUpdate = originals.updateListing;
  }
});

test("marketplace update falls back to the first image when the primary is removed", async () => {
  const originals = {
    findOwnedProperty: Property.findOne,
    findPropertyById: Property.findById,
  };
  const propertyId = new mongoose.Types.ObjectId();
  const property = {
    _id: propertyId,
    primaryImagePublicId: "estate/removed",
    images: [],
    units: [],
    save: async () => {},
    toJSON() {
      return {
        _id: this._id,
        images: this.images,
        primaryImagePublicId: this.primaryImagePublicId,
        listings: [],
      };
    },
  };
  Property.findOne = async () => property;
  Property.findById = () => ({ populate: async () => property });

  try {
    const res = response();
    await updateMarketplaceProperty(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: "owner-user-id" },
        files: [],
        body: {
          payload: JSON.stringify({
            images: [
              {
                title: "Replacement",
                url: "https://images.example/replacement.jpg",
                publicId: "estate/replacement",
              },
            ],
          }),
        },
      },
      res,
    );

    assert.equal(res.statusCode, 200);
    assert.equal(property.primaryImagePublicId, "estate/replacement");
  } finally {
    Property.findOne = originals.findOwnedProperty;
    Property.findById = originals.findPropertyById;
  }
});

test("marketplace update rejects a primary image index outside the submitted image list", async () => {
  const originals = {
    findOwnedProperty: Property.findOne,
  };
  const propertyId = new mongoose.Types.ObjectId();
  const property = {
    _id: propertyId,
    images: [],
    units: [],
    save: async () => {},
  };
  Property.findOne = async () => property;

  try {
    const res = response();
    await updateMarketplaceProperty(
      {
        params: { propertyId: propertyId.toString() },
        user: { userId: "owner-user-id" },
        files: [],
        body: {
          payload: JSON.stringify({
            primaryImageIndex: 1,
            images: [
              {
                title: "Only photo",
                url: "https://images.example/only.jpg",
                publicId: "estate/only",
              },
            ],
          }),
        },
      },
      res,
    );

    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /primary property image/i);
    assert.deepEqual(property.images, []);
  } finally {
    Property.findOne = originals.findOwnedProperty;
  }
});

test("marketplace update rejects a property owned by another user", async () => {
  const originalFindOne = Property.findOne;
  const propertyId = new mongoose.Types.ObjectId().toString();
  let lookupFilter;
  Property.findOne = async (filter) => {
    lookupFilter = filter;
    return null;
  };

  try {
    const res = response();
    await updateMarketplaceProperty(
      {
        params: { propertyId },
        user: { userId: "requesting-user-id" },
        files: [],
        body: { payload: JSON.stringify({ name: "Attempted change" }) },
      },
      res,
    );

    assert.equal(res.statusCode, 404);
    assert.deepEqual(lookupFilter, {
      _id: propertyId,
      ownerId: "requesting-user-id",
    });
  } finally {
    Property.findOne = originalFindOne;
  }
});
