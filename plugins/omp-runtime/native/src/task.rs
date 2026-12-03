//! Minimal N-API blocking task wrapper for desktop operations.

use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::{
	Env, Error, Result, Status, Task,
	bindgen_prelude::{AsyncTask, ToNapiValue, TypeName},
};

pub type Promise<T> = AsyncTask<Blocking<T>>;

pub struct Blocking<T>
where
	T: Send + 'static,
{
	tag:  &'static str,
	work: Option<Box<dyn FnOnce(()) -> Result<T> + Send>>,
}

impl<T> Task for Blocking<T>
where
	T: ToNapiValue + Send + 'static + TypeName,
{
	type JsValue = T;
	type Output = T;

	fn compute(&mut self) -> Result<Self::Output> {
		let work = self
			.work
			.take()
			.ok_or_else(|| Error::from_reason("BlockingTask: work already consumed"))?;
		match catch_unwind(AssertUnwindSafe(|| work(()))) {
			Ok(result) => result,
			Err(payload) => {
				let message = payload
					.downcast_ref::<&str>()
					.map(|s| (*s).to_string())
					.or_else(|| payload.downcast_ref::<String>().cloned())
					.unwrap_or_else(|| "panic".to_string());
				let _ = catch_unwind(AssertUnwindSafe(|| drop(payload)));
				Err(Error::new(
					Status::GenericFailure,
					format!("native task `{}` panicked: {message}", self.tag),
				))
			},
		}
	}

	fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
		Ok(output)
	}
}

pub fn blocking<T, F>(tag: &'static str, _cancel: (), work: F) -> Promise<T>
where
	F: FnOnce(()) -> Result<T> + Send + 'static,
	T: ToNapiValue + TypeName + Send + 'static,
{
	AsyncTask::new(Blocking { tag, work: Some(Box::new(work)) })
}
