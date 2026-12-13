/** Galat domain dengan status HTTP dan kode stabil untuk envelope. */
export class AppError extends Error {
	readonly status: number
	readonly code: string
	constructor(status: number, code: string, message: string) {
		super(message)
		this.status = status
		this.code = code
	}
}

export class ValidationError extends AppError {
	constructor(message: string) {
		super(400, 'VALIDATION_ERROR', message)
	}
}

export class UnauthorizedError extends AppError {
	constructor(message: string) {
		super(401, 'UNAUTHORIZED', message)
	}
}

export class ForbiddenError extends AppError {
	constructor(message: string) {
		super(403, 'FORBIDDEN', message)
	}
}

export class NotFoundError extends AppError {
	constructor(message: string) {
		super(404, 'NOT_FOUND', message)
	}
}

export class ConflictError extends AppError {
	constructor(message: string) {
		super(409, 'CONFLICT', message)
	}
}
