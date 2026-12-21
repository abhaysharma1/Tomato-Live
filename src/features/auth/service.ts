import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import bcrypt from "bcryptjs";
import { AppError } from "../../shared/http/errors.js";
import type { Environment } from "../../config/env.js";
import { issueToken } from "./tokens.js";
import type { AuthenticatedUser, UserRole } from "./types.js";

const passwordRounds = 12;

export class AuthService {
  constructor(
    private readonly pool: Pool,
    private readonly env: Environment,
  ) {}

  async registerCustomer(input: {
    email: string;
    password: string;
    displayName: string;
  }): Promise<{ id: string; token: string }> {
    const id = randomUUID();
    const hash = await bcrypt.hash(input.password, passwordRounds);
    try {
      await this.pool.query(
        "INSERT INTO users (id, role, email, password_hash, display_name) VALUES ($1, 'CUSTOMER', $2, $3, $4)",
        [id, input.email, hash, input.displayName],
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppError(
          409,
          "EMAIL_EXISTS",
          "An account with this email already exists",
        );
      }
      throw error;
    }
    return { id, token: issueToken({ id, role: "CUSTOMER" }, this.env) };
  }

  async login(
    email: string,
    password: string,
  ): Promise<{
    id: string;
    role: UserRole;
    token: string;
  }> {
    const result = await this.pool.query<{
      id: string;
      role: UserRole;
      password_hash: string | null;
    }>(
      "SELECT id, role, password_hash FROM users WHERE lower(email) = lower($1)",
      [email],
    );
    const row = result.rows[0];
    const valid = row?.password_hash
      ? await bcrypt.compare(password, row.password_hash)
      : false;
    if (!row || !valid) {
      throw new AppError(
        401,
        "INVALID_CREDENTIALS",
        "Email or password is incorrect",
      );
    }
    const user = { id: row.id, role: row.role };
    return { ...user, token: issueToken(user, this.env) };
  }

  async provisionActors(input: {
    riders: number;
    restaurants: number;
    customers: number;
    near: { lat: number; lng: number };
    riderCapacity: number;
  }): Promise<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const riders = [];
      const restaurants = [];
      const customers = [];
      for (let i = 0; i < input.riders; i += 1) {
        const user = await this.insertActor(
          client,
          "RIDER",
          `Eval Rider ${i + 1}`,
        );
        const riderId = randomUUID();
        await client.query(
          "INSERT INTO riders (id, user_id, capacity) VALUES ($1, $2, $3)",
          [riderId, user.id, input.riderCapacity],
        );
        riders.push({
          id: riderId,
          token: issueToken(user, this.env),
          capacity: input.riderCapacity,
        });
      }
      for (let i = 0; i < input.restaurants; i += 1) {
        const user = await this.insertActor(
          client,
          "RESTAURANT",
          `Eval Restaurant ${i + 1}`,
        );
        const restaurantId = randomUUID();
        const ring = Math.ceil(Math.sqrt(i + 1));
        const angle = i * 2.399963229728653;
        const latitude = clamp(
          input.near.lat + ring * 0.001 * Math.sin(angle),
          -90,
          90,
        );
        const longitude = clamp(
          input.near.lng + ring * 0.001 * Math.cos(angle),
          -180,
          180,
        );
        await client.query(
          "INSERT INTO restaurants (id, user_id, name, latitude, longitude) VALUES ($1, $2, $3, $4, $5)",
          [
            restaurantId,
            user.id,
            `Eval Restaurant ${i + 1}`,
            latitude,
            longitude,
          ],
        );
        restaurants.push({
          id: restaurantId,
          token: issueToken(user, this.env),
        });
      }
      for (let i = 0; i < input.customers; i += 1) {
        const user = await this.insertActor(
          client,
          "CUSTOMER",
          `Eval Customer ${i + 1}`,
        );
        customers.push({ id: user.id, token: issueToken(user, this.env) });
      }
      await client.query("COMMIT");
      return { riders, restaurants, customers };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertActor(
    client: PoolClient,
    role: UserRole,
    displayName: string,
  ): Promise<AuthenticatedUser> {
    const id = randomUUID();
    await client.query(
      "INSERT INTO users (id, role, display_name) VALUES ($1, $2, $3)",
      [id, role, displayName],
    );
    return { id, role };
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505"
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
