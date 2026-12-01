const mongoose = require("mongoose");
const { Schema } = mongoose;

// Suivi par la famille de l'appel d'un contact de confiance de la nounou (un document par contact
// et par mission). La note est la trace de la famille : jamais montrée à la nounou, jamais dans une
// notification ; visible par l'équipe ISD (vue contrat admin). Aucun téléphone ici.
// Historique conservé (coche / décoche) ; tout est supprimé 30 jours après la fin de la mission
// (planificateur + index TTL sur expireAt).
const trustCheckSchema = new Schema(
  {
    contractId: { type: Schema.Types.ObjectId, ref: "Contract", required: true },
    offerId: { type: Schema.Types.ObjectId, ref: "Offer", required: true },
    family: { type: Schema.Types.ObjectId, ref: "User", required: true },
    provider: { type: Schema.Types.ObjectId, ref: "User", required: true },
    contactId: { type: Schema.Types.ObjectId, required: true }, // _id de User.trustContacts[i]
    calledAt: { type: Date, default: null },
    note: { type: String, default: null, maxlength: 300 },
    // Première coche (la nounou est prévenue une seule fois par contact).
    firstCalledAt: { type: Date, default: null },
    // Instantané minimal du contact figé à la première coche (trace ISD si la nounou le remplace) :
    // jamais le numéro complet.
    snapshot: {
      type: new Schema({ firstName: String, lastName: String, relationLabel: String, phoneMasked: String }, { _id: false }),
      default: null,
    },
    history: {
      type: [new Schema({ called: Boolean, at: Date }, { _id: false })],
      default: [],
    },
    expireAt: { type: Date, default: null },
  },
  { timestamps: true }
);

trustCheckSchema.index({ contractId: 1, contactId: 1 }, { unique: true });
trustCheckSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("TrustCheck", trustCheckSchema);
