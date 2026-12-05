// Pagination des listes de l'Espace ISD : ?page=1, 2… ; une ligne de plus que la page indique
// s'il reste des éléments (hasMore), sans compter toute la collection.
const PAGE_SIZE = 50;
const MAX_PAGE = 1000;

const pageOf = (req) => Math.min(MAX_PAGE, Math.max(1, Number.parseInt(req.query?.page, 10) || 1));
// Applique la page à une requête Mongoose (après le tri).
const paged = (query, page, size = PAGE_SIZE) => query.skip((page - 1) * size).limit(size + 1);
// Coupe la ligne en trop et indique s'il reste une page.
const cut = (rows, size = PAGE_SIZE) => ({ items: rows.slice(0, size), hasMore: rows.length > size });

module.exports = { PAGE_SIZE, pageOf, paged, cut };
