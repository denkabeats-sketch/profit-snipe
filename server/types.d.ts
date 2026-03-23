import "express";

declare global {
  namespace Express {
    interface User {
      id: number;
      email: string;
      plan?: string | null;
    }
  }
}
