import {
  checkPostTransition,
  tiptapListingIds,
  validatePostPublishable,
  type CreatePostBody,
  type ListingLocale,
  type Paginated,
  type PostDetailDto,
  type PostListItemDto,
  type PostListQuery,
  type PostPublishError,
  type PostTransition,
  type UpdatePostBody,
  type UserRef,
} from "@smartprop/shared";
import { Op, Transaction } from "sequelize";
import { ListingModel } from "../../db/models/listing.model.js";
import { PostListingModel } from "../../db/models/post-listing.model.js";
import { PostModel } from "../../db/models/post.model.js";
import { PostTranslationModel } from "../../db/models/post-translation.model.js";
import type { PostRepository } from "../../db/repositories/post.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, forbidden, notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { writeAudit } from "../auth/audit.js";
import {
  loadTenantInfo,
  loadTranslations as loadListingTranslations,
  loadUserRefs,
} from "../listing/listing.loaders.js";
import { allocateSlug } from "../listing/listing.slugs.js";
import { MAX_POST_LIST_PAGE } from "./blog.config.js";
import { invalidTransition } from "./blog.errors.js";
import {
  toPostDetailDto,
  toPostListItemDto,
  type CoverUrls,
  type PostListingRef,
} from "./blog.mapper.js";
import { enqueuePostRevalidation } from "./blog.revalidation.js";

export interface PostServiceDeps {
  repository: PostRepository;
  clock: Clock;
  /** URLs de entrega de la portada (Cloudinary real o falso). */
  coverUrls: CoverUrls;
}

/** 422 `PUBLISH_VALIDATION_FAILED` con la lista por campo de `validatePostPublishable`. */
export function postPublishValidationError(errors: PostPublishError[]): CodedError {
  return new CodedError(
    "La nota está incompleta: complete los datos obligatorios para publicarla",
    422,
    "PUBLISH_VALIDATION_FAILED",
    errors,
  );
}

/**
 * Notas del blog (D1.4, D5, D10, D17; L08). TODO corre en la transaccion del request, ya bajo `app.tenant_id`: el tenant
 * sale del contexto (nunca del body ni de la URL) y una nota de otro tenant es invisible (404, nunca 403). Cada cambio
 * escribe el dato, la auditoria (sin contenido ni datos personales: solo ids y nombres de campos) y, si la nota es o fue
 * publica, encola la revalidacion del sitio en la misma transaccion. Si el request termina con error 4xx, el middleware
 * hace rollback de todo: nada queda a medias.
 *
 * El contenido (`contentJson`) que llega aca YA es la salida normalizada de `parseTiptapDocument` con las imagenes
 * restringidas a la carpeta del blog del tenant (lo hace `validatePostBody` con el tenant de la sesion): la entrada
 * cruda del request nunca se guarda.
 */
export function createPostService({ repository, clock, coverUrls }: PostServiceDeps) {
  /** La nota del tenant del contexto, o 404 (inexistente o de otro tenant, indistinguibles). */
  async function findPost(id: string, lock: boolean): Promise<PostModel> {
    const post = await PostModel.findOne({
      where: { id, tenantId: requireTenantId() },
      ...(lock ? { lock: Transaction.LOCK.UPDATE, transaction: requireContext().transaction } : {}),
    });
    if (!post) throw notFound();
    return post;
  }

  const translationsOf = (postId: string): Promise<PostTranslationModel[]> =>
    PostTranslationModel.findAll({ where: { tenantId: requireTenantId(), postId } });

  const mentionsOf = (postId: string): Promise<PostListingModel[]> =>
    PostListingModel.findAll({
      where: { tenantId: requireTenantId(), postId },
      order: [
        ["createdAt", "ASC"],
        ["listingId", "ASC"],
      ],
    });

  /** Todas las publicaciones del input deben ser del tenant (404 si alguna no existe o es de otro: sin distinguir). */
  async function assertListingsOwned(listingIds: readonly string[]): Promise<void> {
    if (listingIds.length === 0) return;
    const found = await ListingModel.findAll({
      where: { tenantId: requireTenantId(), id: { [Op.in]: [...listingIds] } },
      attributes: ["id"],
    });
    if (found.length !== new Set(listingIds).size) throw notFound();
  }

  async function listingRefs(ids: readonly string[]): Promise<PostListingRef[]> {
    if (ids.length === 0) return [];
    const tenantId = requireTenantId();
    const listings = await ListingModel.findAll({
      where: { tenantId, id: { [Op.in]: [...ids] } },
      attributes: ["id", "status"],
    });
    const titles = await loadListingTranslations(ids);
    const byId = new Map(listings.map((listing) => [listing.id, listing]));
    return ids.flatMap((id) => {
      const listing = byId.get(id);
      if (!listing) return [];
      const own = titles.get(id) ?? [];
      const title = (own.find((t) => t.locale === "es") ?? own[0])?.title ?? null;
      return [{ id, title, status: listing.status }];
    });
  }

  async function authorRef(authorId: string | null): Promise<UserRef | null> {
    if (!authorId) return null;
    return (await loadUserRefs([authorId])).get(authorId) ?? null;
  }

  async function buildDetail(post: PostModel): Promise<PostDetailDto> {
    const [translations, mentions, author] = await Promise.all([
      translationsOf(post.id),
      mentionsOf(post.id),
      authorRef(post.authorId),
    ]);
    const listings = await listingRefs(mentions.map((row) => row.listingId));
    return toPostDetailDto(post, translations, listings, author, coverUrls);
  }

  /**
   * Upsert de las traducciones por idioma. El slug se genera del titulo y es unico por tenant + idioma (si choca, sufijo
   * numerico). Una nota que ya se publico alguna vez (o que no es borrador) CONSERVA el slug de sus traducciones: la URL
   * ya pudo indexarse; en un borrador que nunca se publico se regenera si cambia el titulo. La asignacion se serializa
   * por idioma con un lock de transaccion (en orden fijo de idioma: sin deadlocks).
   */
  async function writeTranslations(
    post: PostModel,
    inputs: ReadonlyArray<
      Omit<CreatePostBody["translations"][number], "status"> & {
        status?: CreatePostBody["translations"][number]["status"] | undefined;
      }
    >,
    now: Date,
  ): Promise<void> {
    const tenantId = requireTenantId();
    const existing = await translationsOf(post.id);
    const frozen = post.status !== "draft" || post.publishedAt !== null;
    const ordered = [...inputs].sort((a, b) => a.locale.localeCompare(b.locale));
    for (const input of ordered) {
      const current = existing.find((row) => row.locale === input.locale);
      const fields = {
        title: input.title,
        excerpt: input.excerpt,
        metaTitle: input.metaTitle,
        metaDescription: input.metaDescription,
        coverAlt: input.coverAlt,
        contentJson: input.contentJson,
        status: input.status,
      };
      const where = { tenantId, postId: post.id, locale: input.locale };
      if (current && (frozen || current.title === input.title)) {
        await PostTranslationModel.update(fields, { where });
        continue;
      }
      await repository.lockSlugSpace(input.locale as ListingLocale);
      const slug = await allocateSlug(input.title, (candidates) =>
        repository.findTakenSlugs(input.locale as ListingLocale, candidates, post.id),
      );
      if (current) {
        await PostTranslationModel.update({ ...fields, slug }, { where });
      } else {
        await PostTranslationModel.create(
          { postId: post.id, tenantId, locale: input.locale, slug, ...fields, createdAt: now },
          { silent: true },
        );
      }
    }
  }

  /** Reemplaza la lista de menciones (borra las que ya no estan, inserta las nuevas) conservando el orden dado. */
  async function writeMentions(
    post: PostModel,
    listingIds: readonly string[],
    now: Date,
  ): Promise<void> {
    const tenantId = requireTenantId();
    const current = await mentionsOf(post.id);
    const keep = new Set(listingIds);
    const have = new Set(current.map((row) => row.listingId));
    const toRemove = current.filter((row) => !keep.has(row.listingId)).map((row) => row.listingId);
    if (toRemove.length > 0) {
      await PostListingModel.destroy({
        where: { tenantId, postId: post.id, listingId: { [Op.in]: toRemove } },
      });
    }
    const toAdd = listingIds.filter((id) => !have.has(id));
    if (toAdd.length > 0) {
      await PostListingModel.bulkCreate(
        toAdd.map((listingId, index) => ({
          postId: post.id,
          listingId,
          tenantId,
          createdAt: new Date(now.getTime() + index),
          updatedAt: now,
        })),
      );
    }
  }

  /**
   * Toda tarjeta de publicacion dentro de una traduccion tiene que estar entre las publicaciones mencionadas de la nota
   * (`PostListing`): el sitio dibuja solo las mencionadas. 422 con la ruta del problema por idioma.
   */
  async function assertCardsMentioned(postId: string): Promise<void> {
    const mentioned = new Set((await mentionsOf(postId)).map((row) => row.listingId));
    const problems = (await translationsOf(postId)).flatMap((t) =>
      tiptapListingIds(t.contentJson).some((id) => !mentioned.has(id))
        ? [
            {
              field: `translations.${t.locale}.contentJson`,
              message:
                "La nota incluye una tarjeta de una publicación que no está entre las mencionadas",
            },
          ]
        : [],
    );
    if (problems.length > 0) throw validationError(problems);
  }

  /** La nota publicada tiene que seguir siendo publicable tras la edicion; si no, 422 y el rollback deshace todo. */
  async function assertPublishable(post: PostModel): Promise<void> {
    const translations = await translationsOf(post.id);
    const errors = validatePostPublishable({
      coverCloudinaryId: post.coverCloudinaryId,
      translations: translations.map((t) => ({
        locale: t.locale,
        title: t.title,
        excerpt: t.excerpt,
        coverAlt: t.coverAlt,
        contentJson: t.contentJson,
        status: t.status,
      })),
    });
    if (errors.length > 0) throw postPublishValidationError(errors);
  }

  return {
    /** Lista del panel con filtros por estado, idioma y titulo. Nunca filas de otro tenant. */
    async list(query: PostListQuery): Promise<Paginated<PostListItemDto>> {
      if (query.page > MAX_POST_LIST_PAGE) {
        throw validationError([
          { field: "page", message: `La página no puede superar ${String(MAX_POST_LIST_PAGE)}` },
        ]);
      }
      const { timezone } = await loadTenantInfo();
      const { rows, total } = await repository.search({
        q: query.q,
        status: query.status,
        locale: query.locale,
        sorts: query.sorts,
        filters: query.filters,
        timeZone: timezone,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      const tenantId = requireTenantId();
      const ids = rows.map((row) => row.id);
      const summaries =
        ids.length === 0
          ? []
          : await PostTranslationModel.findAll({
              where: { tenantId, postId: { [Op.in]: ids } },
              attributes: ["postId", "locale", "status"],
              order: [["locale", "ASC"]],
            });
      const authors = await loadUserRefs(
        rows.map((row) => row.authorId).filter((value): value is string => value !== null),
      );
      return {
        items: rows.map((row) =>
          toPostListItemDto(
            row,
            summaries.filter((s) => s.postId === row.id),
            row.authorId ? (authors.get(row.authorId) ?? null) : null,
            coverUrls,
          ),
        ),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    /** Detalle con todas las traducciones y publicaciones mencionadas. */
    async get(id: string): Promise<PostDetailDto> {
      return buildDetail(await findPost(id, false));
    },

    /** Alta de una nota: nace `draft`, el autor es el usuario de la sesion. No revalida: un borrador no es publico. */
    async create(actor: SessionLocals, input: CreatePostBody): Promise<PostDetailDto> {
      const tenantId = requireTenantId();
      const now = clock.now();
      await assertListingsOwned(input.listingIds);
      // Siempre `draft`: ni el estado, ni el id, ni las fechas se aceptan del body.
      const post = await PostModel.create(
        {
          tenantId,
          authorId: actor.userId,
          status: "draft",
          coverCloudinaryId: input.coverCloudinaryId,
          createdAt: now,
          updatedAt: now,
        },
        { silent: true },
      );
      await writeTranslations(post, input.translations, now);
      await writeMentions(post, input.listingIds, now);
      await assertCardsMentioned(post.id);
      await writeAudit({
        userId: actor.userId,
        entity: "Post",
        entityId: post.id,
        action: "post.create",
        after: { status: "draft", locales: input.translations.map((t) => t.locale) },
      });
      return buildDetail(post);
    },

    /**
     * `PUT /posts/:id`: la portada y las menciones reemplazan lo anterior SI viajan; `translations` hace upsert por
     * idioma (un idioma que no viaja se conserva). El estado solo cambia con la transicion. Una nota publicada tiene que
     * seguir siendo publicable (422 si no). Se puede editar en cualquier estado.
     */
    async update(actor: SessionLocals, id: string, input: UpdatePostBody): Promise<PostDetailDto> {
      const post = await findPost(id, true);
      const now = clock.now();
      if (input.listingIds) await assertListingsOwned(input.listingIds);

      const changed: string[] = [];
      if (input.coverCloudinaryId !== undefined) {
        changed.push("cover");
        await PostModel.update(
          { coverCloudinaryId: input.coverCloudinaryId },
          { where: { id: post.id, tenantId: requireTenantId() } },
        );
      }
      // `updatedAt` se mueve en TODA edicion (es el `lastModified` del sitemap), aunque solo cambien las traducciones, y con
      // la hora del reloj inyectado (Sequelize usaria la del proceso y trata `updatedAt` como solo lectura).
      await repository.touchPost(post.id, now);
      if (input.translations) {
        changed.push(...input.translations.map((t) => `translation.${t.locale}`));
        await writeTranslations(post, input.translations, now);
      }
      if (input.listingIds) {
        changed.push("listings");
        await writeMentions(post, input.listingIds, now);
      }
      await assertCardsMentioned(post.id);
      const current = await findPost(post.id, false);
      if (current.status === "published") await assertPublishable(current);

      await writeAudit({
        userId: actor.userId,
        entity: "Post",
        entityId: post.id,
        action: "post.update",
        after: { changed },
      });
      if (current.status === "published") {
        await enqueuePostRevalidation(post.id, "post.updated", clock);
      }
      return buildDetail(current);
    },

    /**
     * Transicion de estado. La nota se lee con `SELECT ... FOR UPDATE`: dos transiciones simultaneas se serializan y la
     * segunda ve el estado nuevo (una gana, la otra 409). `checkPostTransition` (de `@smartprop/shared`) decide arista y
     * rol; publicar valida los datos reales y responde 422 con la lista por campo SIN tocar nada. El primer
     * `publishedAt` se conserva al republicar. Se revalida el sitio al publicar y al archivar una nota que estaba publica.
     */
    async transition(
      actor: SessionLocals,
      id: string,
      input: PostTransition,
    ): Promise<PostDetailDto> {
      const post = await findPost(id, true);
      const from = post.status;
      const check = checkPostTransition(from, input.to, actor.role);
      if (!check.ok) {
        if (check.code === "FORBIDDEN") throw forbidden();
        throw invalidTransition();
      }
      if (input.to === "published") await assertPublishable(post);

      const now = clock.now();
      await PostModel.update(
        {
          status: check.next,
          ...(post.publishedAt === null && input.to === "published" ? { publishedAt: now } : {}),
        },
        { where: { id: post.id, tenantId: requireTenantId() } },
      );
      await repository.touchPost(post.id, now);
      await writeAudit({
        userId: actor.userId,
        entity: "Post",
        entityId: post.id,
        action: "post.transition",
        before: { status: from },
        after: { status: check.next },
      });
      if (input.to === "published") {
        await enqueuePostRevalidation(post.id, "post.published", clock);
      } else if (input.to === "archived" && from === "published") {
        await enqueuePostRevalidation(post.id, "post.archived", clock);
      }
      return buildDetail(await findPost(post.id, false));
    },
  };
}

export type PostService = ReturnType<typeof createPostService>;
