use std::cell::RefCell;
use v8::{ValueDeserializerHelper, ValueSerializerHelper};

struct CloneDelegate<'a> {
    shared_buffers: RefCell<&'a mut Vec<v8::SharedRef<v8::BackingStore>>>,
    data_clone_err: RefCell<Option<String>>,
}

impl v8::ValueSerializerImpl for CloneDelegate<'_> {
    fn throw_data_clone_error<'s>(
        &self,
        scope: &mut v8::PinScope<'s, '_>,
        message: v8::Local<'s, v8::String>,
    ) {
        let msg = message.to_rust_string_lossy(scope);
        *self.data_clone_err.borrow_mut() = Some(msg.clone());
        let err_str = v8::String::new(scope, &format!("DataCloneError:{msg}")).unwrap();
        let err = v8::Exception::error(scope, err_str);
        scope.throw_exception(err);
    }

    fn get_shared_array_buffer_id<'s>(
        &self,
        _scope: &mut v8::PinScope<'s, '_>,
        shared_array_buffer: v8::Local<'s, v8::SharedArrayBuffer>,
    ) -> Option<u32> {
        let mut list = self.shared_buffers.borrow_mut();
        list.push(v8::SharedArrayBuffer::get_backing_store(&shared_array_buffer));
        Some((list.len() as u32) - 1)
    }
}

impl v8::ValueDeserializerImpl for CloneDelegate<'_> {
    fn get_shared_array_buffer_from_id<'s>(
        &self,
        scope: &mut v8::PinScope<'s, '_>,
        transfer_id: u32,
    ) -> Option<v8::Local<'s, v8::SharedArrayBuffer>> {
        let list = self.shared_buffers.borrow();
        let store = list.get(transfer_id as usize)?.clone();
        Some(v8::SharedArrayBuffer::with_backing_store(scope, &store))
    }
}

/// Native V8 `ValueSerializer` / `ValueDeserializer` implementation for `structuredClone`.
///
/// Expects `(value, transferArrayBuffersArray)`.
/// Supports cycles, shared references, `Date`, `RegExp`, `Map`, `Set`, `BigInt`, `Error` subclasses,
/// `TypedArray` view aliases, `DataView`, `SharedArrayBuffer`, and `ArrayBuffer` transfer/detachment.
pub fn native_structured_clone(
    scope: &mut v8::PinScope<'_, '_>,
    args: v8::FunctionCallbackArguments,
    mut rv: v8::ReturnValue,
) {
    let value = args.get(0);
    let transfer_arg = args.get(1);

    let mut transfer_buffers: Vec<v8::Local<v8::ArrayBuffer>> = Vec::new();
    if let Ok(arr) = v8::Local::<v8::Array>::try_from(transfer_arg) {
        let len = arr.length();
        for i in 0..len {
            let Some(item) = arr.get_index(scope, i) else {
                continue;
            };
            let Ok(ab) = v8::Local::<v8::ArrayBuffer>::try_from(item) else {
                throw_data_clone_error(scope, "Transfer list contains a non-transferable value");
                return;
            };
            if ab.was_detached() {
                throw_data_clone_error(scope, "ArrayBuffer in transfer list is already detached");
                return;
            }
            if transfer_buffers.iter().any(|existing| existing.same_value(ab.into())) {
                throw_data_clone_error(scope, "Duplicate ArrayBuffer in transfer list");
                return;
            }
            transfer_buffers.push(ab);
        }
    }

    let mut shared_buffers: Vec<v8::SharedRef<v8::BackingStore>> = Vec::new();
    let serialized_bytes: Vec<u8> = {
        let delegate = Box::new(CloneDelegate {
            shared_buffers: RefCell::new(&mut shared_buffers),
            data_clone_err: RefCell::new(None),
        });
        let serializer = v8::ValueSerializer::new(scope, delegate);
        serializer.write_header();
        for (idx, ab) in transfer_buffers.iter().enumerate() {
            serializer.transfer_array_buffer(idx as u32, *ab);
        }
        v8::tc_scope!(let tc, scope);
        let ok = serializer.write_value(tc.get_current_context(), value);
        if tc.has_caught() || ok != Some(true) {
            if let Some(exc) = tc.exception() {
                tc.rethrow();
                let _ = exc;
            } else {
                throw_data_clone_error(tc, "Value could not be cloned");
            }
            return;
        }
        serializer.release()
    };

    // Detach transferred ArrayBuffers and extract their BackingStores for the deserializer.
    let mut transferred_stores: Vec<v8::SharedRef<v8::BackingStore>> =
        Vec::with_capacity(transfer_buffers.len());
    for ab in &transfer_buffers {
        if !ab.is_detachable() {
            throw_data_clone_error(scope, "ArrayBuffer is not detachable");
            return;
        }
        let store = ab.get_backing_store();
        ab.detach(None);
        transferred_stores.push(store);
    }

    let delegate = Box::new(CloneDelegate {
        shared_buffers: RefCell::new(&mut shared_buffers),
        data_clone_err: RefCell::new(None),
    });
    let deserializer = v8::ValueDeserializer::new(scope, delegate, &serialized_bytes);
    let context = scope.get_current_context();
    for (idx, store) in transferred_stores.into_iter().enumerate() {
        let new_ab = v8::ArrayBuffer::with_backing_store(scope, &store);
        deserializer.transfer_array_buffer(idx as u32, new_ab);
    }
    if deserializer.read_header(context) != Some(true) {
        throw_data_clone_error(scope, "Failed to read structured clone header");
        return;
    }
    match deserializer.read_value(context) {
        Some(cloned) => rv.set(cloned),
        None => throw_data_clone_error(scope, "Failed to deserialize cloned value"),
    }
}

fn throw_data_clone_error(scope: &mut v8::PinScope<'_, '_>, msg: &str) {
    let s = v8::String::new(scope, &format!("DataCloneError:{msg}")).unwrap();
    let e = v8::Exception::error(scope, s);
    scope.throw_exception(e);
}
