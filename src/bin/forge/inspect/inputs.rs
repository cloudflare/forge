//! A method's input types, with references into a method-local model table.

use forge::{Body, EnumValue, Field, Json, Location, Method, Model, Name, Number, Object, Scalar, Type};
use serde_json::{Map, Value, json};

use crate::json::{number, value};

/// The same key can appear on a parameter and on its schema. Keep both,
/// in the order in which Forge resolves them.
pub(super) fn extensions<'f>(entries: impl Iterator<Item = (&'f str, &'f Json)>) -> Value {
    entries
        .map(|(key, v)| Value::Array(vec![key.into(), value(v)]))
        .collect()
}

pub(super) struct Inputs<'f> {
    method: Method<'f>,
    models: Map<String, Value>,
    pending: Vec<Model<'f>>,
}

impl<'f> Inputs<'f> {
    pub(super) fn new(method: Method<'f>) -> Self {
        Self {
            method,
            models: Map::new(),
            pending: Vec::new(),
        }
    }

    /// Reserve the entry before visiting the model's type. This keeps
    /// recursive and shared references finite, even across media types.
    fn reference(&mut self, model: Model<'f>) -> &'f str {
        let key = model.schema_name();
        if !self.models.contains_key(key) {
            self.models.insert(key.to_owned(), Value::Null);
            self.pending.push(model);
        }
        key
    }

    pub(super) fn models(mut self) -> Value {
        while let Some(model) = self.pending.pop() {
            let mut entry = json!({
                "name": model.name().kebab(),
                "group": model.group().path().map(Name::kebab).collect::<Vec<_>>(),
                "description": model.description(),
                "deprecated": model.is_deprecated(),
                "extensions": extensions(model.extensions()),
            });
            entry["type"] = self.ty(model.ty());
            self.models[model.schema_name()] = entry;
        }
        Value::Object(self.models)
    }

    pub(super) fn body(&mut self, body: Body<'f>) -> Value {
        let mut result = json!({
            "required": body.is_required(),
            "description": body.description(),
            "extensions": extensions(body.extensions()),
            "json": body.json().map(|c| c.media_type()),
        });
        result["contents"] = body
            .contents()
            .map(|content| {
                let mut entry = json!({
                    "mediaType": content.media_type(),
                    "description": content.description(),
                    "extensions": extensions(content.extensions()),
                });
                entry["type"] = self.ty(content.ty());
                entry
            })
            .collect();
        result
    }

    pub(super) fn object(&mut self, object: Object<'f>) -> Value {
        let mut result = json!({"kind": "object"});
        result["fields"] = object.fields().map(|field| self.field(field)).collect();
        if let Some(extra) = object.extra() {
            result["extra"] = self.ty(extra);
        }
        result
    }

    fn field(&mut self, field: Field<'f>) -> Value {
        let mut result = json!({
            "wireName": field.wire_name(),
            "name": field.name().kebab(),
            "required": field.is_required(),
            "description": field.description(),
            "deprecated": field.is_deprecated(),
            "readOnly": field.is_read_only(),
            "writeOnly": field.is_write_only(),
            "sensitive": field.is_sensitive(),
            "extensions": extensions(field.extensions()),
        });
        result["type"] = self.ty(field.ty());
        if let Some(default) = field.default() {
            result["default"] = value(default);
        }
        match self.method.location(field) {
            Some(Location::Path) => result["location"] = "path".into(),
            Some(Location::Query { exploded }) => {
                result["location"] = "query".into();
                result["exploded"] = exploded.into();
            }
            None => {}
        }
        result
    }

    pub(super) fn ty(&mut self, ty: Type<'f>) -> Value {
        match ty {
            Type::Model(model) => json!({"kind": "model", "model": self.reference(model)}),
            Type::Object(object) => self.object(object),
            Type::Scalar(s) => scalar(s),
            Type::Enum(e) => {
                let values: Value = e
                    .values()
                    .map(|v| match v {
                        EnumValue::Boolean(b) => b.into(),
                        EnumValue::String(s) => s.into(),
                        EnumValue::Number(n) => number(n),
                    })
                    .collect();
                json!({"kind": "enum", "values": values})
            }
            Type::Array(a) => {
                let mut result = json!({"kind": "array"});
                result["elem"] = self.ty(a.elem());
                if let Some(min) = a.min_items() {
                    result["minItems"] = min.into();
                }
                if let Some(max) = a.max_items() {
                    result["maxItems"] = max.into();
                }
                result
            }
            Type::Intersection(i) => {
                let mut result = json!({"kind": "intersection"});
                result["members"] = i.members().map(|m| self.ty(m)).collect();
                result
            }
            Type::Union(u) => {
                let mut result = json!({"kind": "union", "exclusive": u.is_exclusive()});
                result["members"] = u.members().map(|m| self.ty(m)).collect();
                if let Some(d) = u.discriminator() {
                    let mut discriminator = json!({"wireName": d.wire_name(), "name": d.name().kebab()});
                    discriminator["cases"] = d
                        .cases()
                        .map(|(tag, ty)| Value::Array(vec![tag.into(), self.ty(ty)]))
                        .collect();
                    if let Some(default) = d.default() {
                        discriminator["default"] = self.reference(default).into();
                    }
                    result["discriminator"] = discriminator;
                }
                result
            }
        }
    }
}

fn scalar(s: Scalar) -> Value {
    let name = match s {
        Scalar::Unknown => "unknown",
        Scalar::Null => "null",
        Scalar::Boolean => "boolean",
        Scalar::String => "string",
        Scalar::Uuid => "uuid",
        Scalar::DateTime => "date-time",
        Scalar::Date => "date",
        Scalar::Bytes => "bytes",
        Scalar::Binary => "binary",
        Scalar::Number(n) => {
            let format = match n {
                Number::Int => "int",
                Number::Int8 => "int8",
                Number::Int16 => "int16",
                Number::Int32 => "int32",
                Number::Int64 => "int64",
                Number::Uint8 => "uint8",
                Number::Uint16 => "uint16",
                Number::Uint32 => "uint32",
                Number::Uint64 => "uint64",
                Number::Float => "float",
                Number::Double => "double",
            };
            return json!({"kind": "scalar", "scalar": "number", "number": format});
        }
    };
    json!({"kind": "scalar", "scalar": name})
}
